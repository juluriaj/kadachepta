"""Sign-in flows.

- Guests: listening needs no sign-in. The app gives each device a guest account (services/guests.py).
- Everyone else: username/email + password, then TOTP for staff. Listeners create their own account with a username.
- Web: "Continue with Google" when configured (routers/google_auth.py), then TOTP for staff the same way.
- Listeners, when email is on (KC_EMAIL_ENABLED): passwordless email one-time code (creates the account on first use).
- Web gets an httpOnly session cookie; mobile gets access + rotating refresh tokens.
- Staff can tick "remember this device" at the code step: for 30 days that device needs only the password. Web keeps
  the token in an httpOnly cookie, the apps in the keychain. Changing the password, an admin reset or an MFA reset
  forgets every remembered device.
"""

from __future__ import annotations

import re
import uuid
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import ratelimit
from ..auth import (
    DEVICE_COOKIE, SESSION_COOKIE, Identity, audit, create_session, forget_devices, optional_identity,
    remembered_device, require_account, require_identity, utcnow, web_lifetime,
)
from ..config import get_settings
from ..db import get_db
from ..mailer import send_email
from ..models import AuthSession, EmailOtp, User
from ..security import (
    GUEST_ROLE, STAFF_ROLES, hash_password, new_otp_code, new_totp_secret, permissions_for, token_hash, totp_uri,
    verify_password, verify_totp,
)
from ..services.guests import create_guest, new_listener, tidy_guests

router = APIRouter(prefix="/api", tags=["auth"])

Client = Literal["web", "mobile"]
# No "@", so a username can never be mistaken for someone's email address at sign-in.
USERNAME = re.compile(r"^[a-z0-9][a-z0-9._-]{2,29}$")
MIN_PASSWORD = 8


class PasswordLogin(BaseModel):
    username: str = Field(min_length=1, max_length=254)
    password: str = Field(min_length=1, max_length=512)
    client: Client = "web"
    deviceToken: str | None = Field(default=None, max_length=128)  # apps: a remembered device (web uses a cookie)


class GuestStart(BaseModel):
    client: Client = "web"
    uiLanguage: Literal["en", "te"] = "en"


class Registration(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=128)
    client: Client = "web"


def check_new_password(password: str) -> None:
    if len(password) < MIN_PASSWORD:
        raise HTTPException(status_code=422, detail=f"Use a password of at least {MIN_PASSWORD} characters.")


class OtpRequest(BaseModel):
    email: EmailStr


class OtpVerify(BaseModel):
    email: EmailStr
    code: str = Field(min_length=6, max_length=6)
    client: Client = "web"


class TotpCode(BaseModel):
    code: str = Field(min_length=6, max_length=8)
    rememberDevice: bool = False


class RefreshRequest(BaseModel):
    refreshToken: str


def _mfa_state(user: User) -> dict:
    settings = get_settings()
    staff = user.role in STAFF_ROLES
    return {
        "mfaRequired": staff and user.totp_enabled,
        "mfaEnrollmentRequired": staff and settings.staff_mfa_required and not user.totp_enabled,
    }


def session_response(db: Session, user: User, request: Request, response: Response, client: Client,
                      *, mfa_verified: bool = False) -> dict:
    user.last_login_at = utcnow()
    body = {
        "authenticated": True, "userId": user.id, "username": user.handle, "displayName": user.display_name,
        "email": user.email, "role": user.role, "permissions": permissions_for(user.role),
        "uiLanguage": user.ui_language, "listeningLanguages": user.listening_languages,
        **_mfa_state(user),
    }
    if mfa_verified:
        body.update(mfaRequired=False, mfaEnrollmentRequired=False)
    if body["mfaRequired"] or body["mfaEnrollmentRequired"]:
        body["permissions"] = []
    if client == "mobile":
        family = str(uuid.uuid4())
        body["accessToken"] = create_session(db, user, "access", request, family_id=family, mfa_verified=mfa_verified)
        body["refreshToken"] = create_session(db, user, "refresh", request, family_id=family, mfa_verified=mfa_verified)
        body["accessTokenExpiresIn"] = get_settings().access_token_minutes * 60
    else:
        token = create_session(db, user, "web", request, mfa_verified=mfa_verified)
        _set_cookie(response, token, user)
    db.commit()
    return body


def remembered(db: Session, user: User, request: Request, token: str | None) -> bool:
    """Whether this device was remembered at the code step, so a team member skips the authenticator code."""
    if user.role not in STAFF_ROLES or not user.totp_enabled:
        return False
    device = remembered_device(db, user, token)
    if device:
        device.last_used_at = utcnow()
        audit(db, "mfa.remembered-device", request, user.id, device=device.id)
    return device is not None


def _set_cookie(response: Response, token: str, user: User) -> None:
    settings = get_settings()
    response.set_cookie(SESSION_COOKIE, token, httponly=True, samesite="lax", secure=settings.cookie_secure,
                        max_age=int(web_lifetime(user).total_seconds()), path="/")


@router.post("/login")
def password_login(payload: PasswordLogin, request: Request, response: Response, db: Session = Depends(get_db)):
    ratelimit.limit_ip(request, "login", 10, 60)
    ratelimit.check(f"login:user:{payload.username.lower()}", 20, 15 * 60)
    identifier = payload.username.strip().lower()
    user = db.scalars(select(User).where(
        (func.lower(User.username) == identifier) | (func.lower(User.email) == identifier))).first()
    valid, needs_rehash = verify_password(payload.password, user.password_hash if user else None)
    if not user or not valid or user.disabled_at:
        audit(db, "login.failed", request, user.id if user else None, username=identifier)
        db.commit()
        raise HTTPException(status_code=401, detail="Invalid username or password.")
    if needs_rehash:
        user.password_hash = hash_password(payload.password)
    audit(db, "login.password", request, user.id)
    verified = remembered(db, user, request, payload.deviceToken or request.cookies.get(DEVICE_COOKIE))
    return session_response(db, user, request, response, payload.client, mfa_verified=verified)


@router.post("/auth/guest")
def start_guest(payload: GuestStart, request: Request, response: Response,
                identity: Identity | None = Depends(optional_identity), db: Session = Depends(get_db)):
    """Listening without signing in. A device that's already signed in keeps its account."""
    if identity:
        return session(request, response, identity, db)
    ratelimit.limit_ip(request, "guest", 120, 60 * 60)  # generous: Indian phone networks share addresses
    tidy_guests(db)
    body = session_response(db, create_guest(db, payload.uiLanguage), request, response, payload.client)
    return {**body, **_sign_in_options()}


@router.post("/auth/register")
def register(payload: Registration, request: Request, response: Response,
             identity: Identity | None = Depends(optional_identity), db: Session = Depends(get_db)):
    ratelimit.limit_ip(request, "register", 10, 60 * 60)
    username = payload.username.strip().lower()
    if not USERNAME.match(username):
        raise HTTPException(status_code=422, detail="Use 3 to 30 letters, numbers, dots, dashes or underscores for "
                                                    "your username, starting with a letter or number.")
    check_new_password(payload.password)
    taken = HTTPException(status_code=409, detail="That username is taken. Try another one.")
    if db.scalar(select(User.id).where(func.lower(User.username) == username)):
        raise taken
    try:
        user = new_listener(db, identity, username=username, display_name=username,
                            password_hash=hash_password(payload.password))
    except IntegrityError:  # someone took it a moment ago
        db.rollback()
        raise taken from None
    audit(db, "account.created", request, user.id, method="password")
    return session_response(db, user, request, response, payload.client)


def _require_email() -> None:
    if not get_settings().email_enabled:
        raise HTTPException(status_code=404, detail="Email sign-in isn't available. Sign in with your username "
                                                    "and password.")


@router.post("/auth/otp/request", status_code=202)
def request_otp(payload: OtpRequest, request: Request, db: Session = Depends(get_db)):
    _require_email()
    email = payload.email.lower()
    ratelimit.limit_ip(request, "otp-request", 10, 15 * 60)
    ratelimit.check(f"otp-request:email:{email}", 3, 10 * 60)
    code = new_otp_code()
    db.execute(update(EmailOtp).where(EmailOtp.email == email, EmailOtp.consumed_at.is_(None))
               .values(consumed_at=utcnow()))
    db.add(EmailOtp(email=email, code_hash=token_hash(f"{email}:{code}"),
                    expires_at=utcnow() + timedelta(minutes=get_settings().otp_ttl_minutes)))
    db.commit()
    send_email(email, f"Your KathaChepta code: {code}",
               f"Your sign-in code is {code}. It expires in {get_settings().otp_ttl_minutes} minutes.\n\n"
               "If you didn't ask for this, you can ignore this email.")
    return {"ok": True, "expiresInMinutes": get_settings().otp_ttl_minutes}


@router.post("/auth/otp/verify")
def verify_otp(payload: OtpVerify, request: Request, response: Response,
               identity: Identity | None = Depends(optional_identity), db: Session = Depends(get_db)):
    _require_email()
    email = payload.email.lower()
    ratelimit.limit_ip(request, "otp-verify", 20, 15 * 60)
    otp = db.scalars(select(EmailOtp).where(EmailOtp.email == email, EmailOtp.consumed_at.is_(None))
                     .order_by(EmailOtp.id.desc())).first()
    if not otp or otp.expires_at < utcnow() or otp.attempts >= 5:
        raise HTTPException(status_code=401, detail="That code has expired. Request a new one.")
    if otp.code_hash != token_hash(f"{email}:{payload.code.strip()}"):
        otp.attempts += 1
        db.commit()
        raise HTTPException(status_code=401, detail="That code isn't right. Check the email and try again.")
    otp.consumed_at = utcnow()
    user = db.scalars(select(User).where(func.lower(User.email) == email)).first()
    if not user:
        user = new_listener(db, identity, email=email, display_name=email.split("@")[0])
        audit(db, "account.created", request, user.id, method="email-otp")
    if user.disabled_at:
        raise HTTPException(status_code=403, detail="This account is disabled.")
    audit(db, "login.otp", request, user.id)
    return session_response(db, user, request, response, payload.client)


@router.post("/auth/refresh")
def refresh(payload: RefreshRequest, request: Request, db: Session = Depends(get_db)):
    ratelimit.limit_ip(request, "refresh", 60, 60)
    row = db.scalars(select(AuthSession).where(AuthSession.token_hash == token_hash(payload.refreshToken))).first()
    if not row or row.kind != "refresh":
        raise HTTPException(status_code=401, detail="Invalid refresh token.")
    if row.revoked_at:
        # A rotated token was reused: assume theft and end the whole token family.
        db.execute(update(AuthSession).where(AuthSession.family_id == row.family_id, AuthSession.revoked_at.is_(None))
                   .values(revoked_at=utcnow()))
        audit(db, "token.reuse-detected", request, row.user_id, family=row.family_id)
        db.commit()
        raise HTTPException(status_code=401, detail="Session ended for security reasons. Please sign in again.")
    if row.expires_at < utcnow() or row.user.disabled_at:
        raise HTTPException(status_code=401, detail="Session expired. Please sign in again.")
    row.revoked_at = utcnow()
    access = create_session(db, row.user, "access", request, family_id=row.family_id, mfa_verified=row.mfa_verified)
    new_refresh = create_session(db, row.user, "refresh", request, family_id=row.family_id,
                                 mfa_verified=row.mfa_verified)
    db.commit()
    return {"accessToken": access, "refreshToken": new_refresh,
            "accessTokenExpiresIn": get_settings().access_token_minutes * 60}


@router.post("/logout")
def logout(request: Request, response: Response, identity: Identity | None = Depends(optional_identity),
           db: Session = Depends(get_db)):
    if identity:
        now = utcnow()
        identity.session.revoked_at = now
        if identity.session.family_id:
            db.execute(update(AuthSession).where(AuthSession.family_id == identity.session.family_id,
                                                 AuthSession.revoked_at.is_(None)).values(revoked_at=now))
        audit(db, "logout", request, identity.user.id)
        db.commit()
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


def _sign_in_options() -> dict:
    """What the sign-in screen offers people without an account."""
    settings = get_settings()
    return {"emailSignIn": settings.email_enabled, "googleSignIn": settings.google_enabled}


@router.get("/session")
def session(request: Request, response: Response, identity: Identity | None = Depends(optional_identity),
            db: Session = Depends(get_db)):
    if not identity:
        return {"authenticated": False, **_sign_in_options()}
    user, row = identity.user, identity.session
    if row.kind == "web" and user.role not in STAFF_ROLES:
        # Opening the app starts the 60 days again, so people who keep listening are never signed out.
        expires = utcnow() + web_lifetime(user)
        if expires - row.expires_at > timedelta(days=1):
            row.expires_at = expires
            db.commit()
            _set_cookie(response, request.cookies[SESSION_COOKIE], user)
    body = {**identity.public(), **_mfa_state(user)}
    if user.role == GUEST_ROLE:
        body.update(_sign_in_options())
    if identity.session.mfa_verified:
        body.update(mfaRequired=False, mfaEnrollmentRequired=False)
    return body


@router.post("/auth/totp/setup")
def totp_setup(identity: Identity = Depends(require_account), db: Session = Depends(get_db)):
    user = identity.user
    if user.totp_enabled:
        raise HTTPException(status_code=409, detail="Two-factor authentication is already enabled.")
    user.totp_secret = new_totp_secret()
    forget_devices(db, user.id)  # remembered for the old authenticator
    db.commit()
    return {"secret": user.totp_secret, "otpauthUri": totp_uri(user.totp_secret, user.handle)}


@router.post("/auth/totp/verify")
def totp_verify(payload: TotpCode, request: Request, response: Response, identity: Identity = Depends(require_identity),
                db: Session = Depends(get_db)):
    ratelimit.check(f"totp:user:{identity.user.id}", 10, 15 * 60)
    user = identity.user
    if not user.totp_secret or not verify_totp(user.totp_secret, payload.code):
        audit(db, "mfa.failed", request, user.id)
        db.commit()
        raise HTTPException(status_code=401, detail="That code isn't right. Check your authenticator app.")
    if not user.totp_enabled:
        user.totp_enabled = True
        audit(db, "mfa.enabled", request, user.id)
    identity.session.mfa_verified = True
    audit(db, "mfa.verified", request, user.id)
    body = {**identity.public(), "permissions": permissions_for(user.role), "mfaVerified": True,
            "mfaRequired": False, "mfaEnrollmentRequired": False}
    if payload.rememberDevice:
        token = create_session(db, user, "device", request)
        audit(db, "mfa.device-remembered", request, user.id)
        if identity.session.kind == "web":
            settings = get_settings()
            response.set_cookie(DEVICE_COOKIE, token, httponly=True, samesite="lax", secure=settings.cookie_secure,
                                max_age=settings.trusted_device_days * 86400, path="/api")
        else:
            body["deviceToken"] = token
    db.commit()
    return body


@router.get("/auth/devices")
def list_devices(identity: Identity = Depends(require_identity), db: Session = Depends(get_db)):
    rows = db.scalars(select(AuthSession).where(
        AuthSession.user_id == identity.user.id, AuthSession.kind == "device", AuthSession.revoked_at.is_(None),
        AuthSession.expires_at > utcnow()).order_by(AuthSession.created_at.desc())).all()
    return {"days": get_settings().trusted_device_days, "devices": [
        {"id": row.id, "createdAt": row.created_at, "lastUsedAt": row.last_used_at, "expiresAt": row.expires_at,
         "userAgent": row.user_agent} for row in rows]}


@router.post("/auth/devices/forget")
def forget_all_devices(request: Request, response: Response, identity: Identity = Depends(require_identity),
                       db: Session = Depends(get_db)):
    count = forget_devices(db, identity.user.id)
    audit(db, "mfa.devices-forgotten", request, identity.user.id, count=count)
    db.commit()
    response.delete_cookie(DEVICE_COOKIE, path="/api")
    return {"ok": True, "forgotten": count}
