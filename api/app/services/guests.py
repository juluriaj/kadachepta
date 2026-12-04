"""Guests: people who listen without signing in.

Each device gets a "guest" account with one grown-up profile and nothing that identifies the person, so resuming,
favorites and recommendations work exactly as they do for everyone else. Signing up turns the guest into a listener
account, history included. Anything that needs a name or lasts beyond the device asks for an account (require_account).
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import delete, exists, func, select, update
from sqlalchemy.orm import Session

from ..auth import Identity, utcnow
from ..models import AuthSession, Household, ListenerFavorite, ListeningProgress, User
from ..security import GUEST_ROLE

GUEST_NAME = "Guest"
UNUSED_AFTER = timedelta(days=2)


def create_guest(db: Session, ui_language: str) -> User:
    """The caller commits."""
    user = User(role=GUEST_ROLE, display_name=GUEST_NAME, ui_language=ui_language)
    db.add(user)
    db.flush()
    return user


def new_listener(db: Session, identity: Identity | None, *, display_name: str, **fields: Any) -> User:
    """A new listener account: this device's guest with its listening history, or a fresh one. The caller commits."""
    if identity is None or identity.role != GUEST_ROLE:
        user = User(role="listener", display_name=display_name, **fields)
        db.add(user)
        db.flush()
        return user
    user = identity.user
    user.role, user.display_name = "listener", display_name
    for name, value in fields.items():
        setattr(user, name, value)
    user.created_at = utcnow()  # when the account was opened, not when the device first listened
    household = db.scalars(select(Household).where(Household.owner_user_id == user.id)).first()
    if household:
        household.name = display_name
        for profile in household.profiles:
            if profile.name == GUEST_NAME:
                profile.name = display_name[:60]
    db.execute(update(AuthSession).where(AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None))
               .values(revoked_at=utcnow()))
    db.flush()
    return user


def tidy_guests(db: Session) -> None:
    """Removes guests who opened the app and never played or saved anything, and the sign-in details (IP address,
    browser) of guests who can't come back. What the latter heard stays, as anonymous listening counts. The caller commits."""
    now = utcnow()
    guests = select(User.id).where(User.role == GUEST_ROLE)
    recent = exists().where(AuthSession.user_id == User.id,
                            func.coalesce(AuthSession.last_used_at, AuthSession.created_at) > now - UNUSED_AFTER)
    db.execute(delete(User).where(
        User.role == GUEST_ROLE, User.created_at < now - UNUSED_AFTER, ~recent,
        ~exists().where(ListeningProgress.user_id == User.id), ~exists().where(ListenerFavorite.user_id == User.id),
    ).execution_options(synchronize_session=False))
    db.execute(delete(AuthSession).where(AuthSession.user_id.in_(guests), AuthSession.expires_at < now)
               .execution_options(synchronize_session=False))
