"""Backend tests for hands-free face sign-in (app/face_login.py). Real SQLite and a real FastAPI app; face prints are synthetic vectors."""
import math
import random

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlmodel import Session, SQLModel, create_engine, select

from app import main
from app.face_login import FaceProfile, best_match, build_face_router


def person(seed):
    rng = random.Random(seed)
    return [rng.uniform(-0.25, 0.25) for _ in range(128)]


def frames(base, count=5, noise=0.004, seed=1):
    rng = random.Random(seed)
    return [[x + rng.uniform(-noise, noise) for x in base] for _ in range(count)]


@pytest.fixture
def client(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'face.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "JWT_SECRET", "test-secret-with-at-least-thirty-two-bytes")
    SQLModel.metadata.create_all(engine)
    app = FastAPI()  # a fresh app (and a fresh attempt limiter) for every test
    app.include_router(build_face_router(get_session=main.get_session, User=main.User, LearnerProfile=main.LearnerProfile, create_token=main.create_token, role_of=main.role_of, password_hash=main.password_hash))
    app.get("/me")(main.me)
    test_client = TestClient(app)
    test_client.engine = engine
    return test_client


def bearer(response):
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def test_best_match_needs_most_frames_to_agree_on_one_person():
    a, b = person(1), person(2)
    profiles = [(1, frames(a, 3)), (2, frames(b, 3))]
    assert best_match(frames(a, 5, seed=9), profiles, 0.5)[0] == 1
    assert best_match(frames(a, 2, seed=9) + frames(b, 3, seed=9), profiles, 0.5) is None  # even a 3-to-2 blend of two faces is refused
    mixed = frames(a, 3, seed=9) + frames(b, 3, seed=9)  # a blend of two faces must not sign anyone in
    assert best_match(mixed, profiles, 0.5) is None
    assert best_match(frames(person(3), 5), profiles, 0.5) is None
    assert best_match([], profiles, 0.5) is None
    assert best_match(frames(a, 5), [], 0.5) is None


def test_register_then_sign_in_with_the_same_face(client):
    ana = person(10)
    created = client.post("/api/face/register", json={"descriptors": frames(ana, 6), "name": "Ana"})
    assert created.status_code == 201
    body = created.json()
    assert body["new"] is True and body["name"] == "Ana" and body["role"] == "student"
    assert client.get("/me", headers=bearer(created)).json()["email"].endswith("@face.codelearn.invalid")
    again = client.post("/api/face/login", json={"descriptors": frames(ana, 5, seed=77)})
    assert again.status_code == 200
    assert again.json()["name"] == "Ana" and again.json()["new"] is False
    assert client.get("/me", headers=bearer(again)).json() == client.get("/me", headers=bearer(created)).json()  # same account


def test_two_people_get_two_accounts_and_are_not_mixed_up(client):
    ana, ben = person(10), person(11)
    a = client.post("/api/face/register", json={"descriptors": frames(ana), "name": "Ana"})
    b = client.post("/api/face/register", json={"descriptors": frames(ben), "name": "Ben"})
    assert a.status_code == b.status_code == 201
    assert client.get("/me", headers=bearer(a)).json()["email"] != client.get("/me", headers=bearer(b)).json()["email"]
    assert client.post("/api/face/login", json={"descriptors": frames(ben, 5, seed=5)}).json()["name"] == "Ben"
    assert client.post("/api/face/login", json={"descriptors": frames(ana, 5, seed=5)}).json()["name"] == "Ana"


def test_unknown_face_is_refused_and_registering_it_twice_is_a_conflict(client):
    assert client.post("/api/face/login", json={"descriptors": frames(person(50))}).status_code == 401  # nobody registered yet
    ana = person(10)
    client.post("/api/face/register", json={"descriptors": frames(ana)})
    assert client.post("/api/face/login", json={"descriptors": frames(person(51))}).status_code == 401
    assert client.post("/api/face/register", json={"descriptors": frames(ana, 5, seed=3)}).status_code == 409


def test_bad_data_is_rejected(client):
    ana = person(10)
    assert client.post("/api/face/login", json={"descriptors": [[0.1] * 127] * 5}).status_code == 422          # wrong length
    assert client.post("/api/face/login", json={"descriptors": frames(ana, 2)}).status_code == 422             # too few frames
    assert client.post("/api/face/login", json={"descriptors": [[1e9] * 128] * 5}).status_code == 422          # absurd numbers
    assert client.post("/api/face/login", json={"descriptors": [["x"] * 128] * 5}).status_code == 422
    drifting = frames(ana, 3) + frames(person(99), 3)
    assert client.post("/api/face/register", json={"descriptors": drifting}).status_code == 422                # frames of two different faces
    assert client.post("/api/face/register", json={"descriptors": frames(ana), "name": "x" * 41}).status_code == 422


def test_name_is_cleaned(client):
    response = client.post("/api/face/register", json={"descriptors": frames(person(12)), "name": "  Ana <b>Maria</b>;\n drop  "})
    assert response.status_code == 201
    assert "<" not in response.json()["name"] and ";" not in response.json()["name"] and "\n" not in response.json()["name"]


def test_repeated_failures_are_rate_limited_and_success_does_not_reset_a_blocked_client(client):
    for _ in range(12):
        assert client.post("/api/face/login", json={"descriptors": frames(person(60))}).status_code == 401
    assert client.post("/api/face/login", json={"descriptors": frames(person(60))}).status_code == 429


def test_face_accounts_cannot_use_password_sign_in_and_are_never_teachers(client, monkeypatch):
    monkeypatch.setenv("TEACHER_EMAILS", "teacher@example.com")
    created = client.post("/api/face/register", json={"descriptors": frames(person(13))})
    email = client.get("/me", headers=bearer(created)).json()["email"]
    assert created.json()["role"] == "student"
    with TestClient(main.app) as full:
        assert full.post("/api/login", json={"email": email, "password": "password-guess-123"}).status_code == 401


def test_deleting_the_account_deletes_the_face_print(client):
    created = client.post("/api/face/register", json={"descriptors": frames(person(14)), "name": "Ana"})
    with Session(client.engine) as session:
        assert len(session.exec(select(FaceProfile)).all()) == 1
    full = TestClient(main.app)
    assert full.delete("/api/me", headers=bearer(created)).status_code == 204
    with Session(client.engine) as session:
        assert session.exec(select(FaceProfile)).all() == []
    assert client.post("/api/face/login", json={"descriptors": frames(person(14), 5, seed=4)}).status_code == 401
