"""Listening without signing in, and turning a guest into an account."""

from datetime import timedelta

import pytest
from sqlalchemy import select, update

from app.auth import utcnow
from app.config import get_settings
from app.models import AuthSession, ListeningProgress, User
from app.services.guests import tidy_guests

from .conftest import login, make_asset, make_user

STORY = "a" * 16


def start(client, **extra):
    response = client.post("/api/auth/guest", json=extra)
    assert response.status_code == 200, response.text
    return response.json()


def listen(client, seconds=100):
    body = {"assetId": STORY, "seconds": seconds, "position": seconds, "started": True}
    assert client.post("/api/me/listening", json=body).status_code == 200


@pytest.fixture
def story(db):
    return make_asset(db, STORY, ready_to_publish=True, status="published")


def test_guest_listens_resumes_and_saves(client, db, story):
    guest = start(client, uiLanguage="te")
    assert guest["role"] == "guest" and guest["uiLanguage"] == "te" and "googleSignIn" in guest
    assert len(client.get("/api/catalog").json()["items"]) == 1
    listen(client)
    assert client.post("/api/me/favorites", json={"assetId": STORY, "saved": True}).json()["ids"] == [STORY]
    detail = client.get(f"/api/stories/{STORY}").json()
    assert detail["favorite"] and detail["progress"]["position"] == 100
    assert start(client)["userId"] == guest["userId"]  # the same device keeps its guest
    assert client.get("/api/session").json()["role"] == "guest"


@pytest.mark.parametrize(("method", "path", "body"), [
    ("post", "/api/me/playlists", {"name": "Bedtime"}),
    ("post", f"/api/stories/{STORY}/rating", {"story": 5}),
    ("post", f"/api/stories/{STORY}/review", {"text": "Lovely story"}),
    ("post", "/api/narrators/named/Someone/follow", {"following": True}),
    ("post", "/api/household/profiles", {"name": "Anu", "ageBand": "3-5"}),
    ("post", "/api/household/pin", {"pin": "1234"}),
    ("post", "/api/me/password", {"newPassword": "long enough"}),
    ("post", "/api/narrator/apply", {"displayName": "A", "languages": ["te"], "agreementVersion": "x"}),
])
def test_personal_features_ask_for_an_account(client, story, method, path, body):
    start(client)
    response = getattr(client, method)(path, json=body)
    if response.status_code == 404:
        pytest.fail(f"{path} doesn't exist")
    assert (response.status_code, response.json()["code"]) == (403, "account-required")


def test_signing_up_keeps_the_history(client, db, story):
    guest = start(client)
    listen(client)
    old_cookie = client.cookies["kc_session"]
    account = client.post("/api/auth/register", json={"username": "amma", "password": "long enough"}).json()
    assert account["userId"] == guest["userId"] and account["role"] == "listener" and account["username"] == "amma"
    household = client.get("/api/household").json()
    assert [p["name"] for p in household["profiles"]] == ["amma"] and not household["household"]["onboarded"]
    assert client.get(f"/api/stories/{STORY}").json()["progress"]["position"] == 100
    assert client.post("/api/me/playlists", json={"name": "Bedtime"}).status_code == 201
    client.cookies.clear()
    client.cookies.set("kc_session", old_cookie)
    assert client.get("/api/session").json()["authenticated"] is False  # the guest's own session ended


def test_taken_username_leaves_the_guest_alone(client, db, story):
    make_user(db, "amma", "listener")
    start(client)
    listen(client)
    assert client.post("/api/auth/register", json={"username": "amma", "password": "long enough"}).status_code == 409
    assert client.get("/api/session").json()["role"] == "guest"


def test_guest_signing_in_gets_their_own_account(client, db, story):
    user = make_user(db, "amma", "listener")
    start(client)
    assert login(client, "amma")["userId"] == user.id
    assert client.get("/api/session").json()["username"] == "amma"


def test_guests_stay_out_of_the_user_list(client, db):
    start(client)
    make_user(db, "boss", "admin")
    login(client, "boss")
    assert client.get("/api/admin/users?q=guest").json()["items"] == []


def test_tidy_removes_only_unused_guests(client, db, story):
    unused = start(client)["userId"]
    client.cookies.clear()
    used = start(client)["userId"]
    listen(client)
    member = make_user(db, "amma", "listener").id
    long_ago = utcnow() - timedelta(days=100)
    db.execute(update(User).values(created_at=long_ago))
    db.execute(update(AuthSession).values(created_at=long_ago, last_used_at=long_ago, expires_at=long_ago))
    tidy_guests(db)
    db.commit()
    assert set(db.scalars(select(User.id))) == {used, member} and unused != used
    assert db.scalars(select(ListeningProgress)).one().user_id == used  # kept as an anonymous count
    assert not db.scalars(select(AuthSession)).all()


def test_listeners_stay_signed_in_and_staff_do_not(client, db):
    make_user(db, "amma", "listener")
    make_user(db, "ed", "editor")
    login(client, "amma")
    row = db.scalars(select(AuthSession)).one()
    assert row.expires_at - utcnow() > timedelta(days=59)
    row.expires_at = utcnow() + timedelta(days=5)  # back after 55 days: the 60 start again
    db.commit()
    response = client.get("/api/session")
    assert f"Max-Age={60 * 86400}" in response.headers["set-cookie"]
    db.refresh(row)
    assert row.expires_at - utcnow() > timedelta(days=59)
    assert "set-cookie" not in client.get("/api/session").headers  # once a day is enough

    login(client, "ed")
    staff = db.scalars(select(AuthSession).order_by(AuthSession.id.desc())).first()
    assert staff.expires_at - utcnow() <= timedelta(hours=get_settings().session_ttl_hours)


def test_becoming_an_editor_ends_a_long_session(client, db):
    user = make_user(db, "amma", "listener")
    login(client, "amma")
    user.role = "editor"
    db.execute(update(AuthSession).values(created_at=utcnow() - timedelta(days=1)))
    db.commit()
    assert client.get("/api/session").json()["authenticated"] is False
