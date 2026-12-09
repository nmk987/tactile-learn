"""Hands-free face sign-in for the sign-in page.

The browser (face-api.js, bundled in app/static/vendor/face-api) turns a camera frame into a 128-number face print.
Only those numbers are sent here: no photo or video ever reaches the server. This module stores the prints, compares a
new print with the stored ones, and returns the same kind of session token as password sign-in.

Wired into the app with three lines in app/main.py (see FACE_LOGIN.md). It does not touch any other route or table.
"""
from datetime import datetime, timezone
from typing import Optional
import json, math, os, re, secrets, threading, time

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlmodel import Field as SQLField, Session, SQLModel, select

DESCRIPTOR_SIZE = 128
MIN_SAMPLES, MAX_SAMPLES = 3, 8
FACE_EMAIL_DOMAIN = "face.codelearn.invalid"  # .invalid can never be a real mailbox, so a face account can never collide with a real email


def match_threshold() -> float:
    """Largest distance between two face prints that still counts as the same person (face-api's usual value is 0.6; 0.5 is stricter)."""
    try: return min(0.6, max(0.3, float(os.getenv("FACE_MATCH_THRESHOLD") or 0.5)))
    except ValueError: return 0.5


class FaceProfile(SQLModel, table=True):
    id: Optional[int] = SQLField(default=None, primary_key=True)
    user_id: int = SQLField(index=True, unique=True)
    descriptors_json: str  # a few 128-number face prints from registration (never images)
    display_name: str = ""
    created_at: datetime = SQLField(default_factory=lambda: datetime.now(timezone.utc))


class FaceSamples(BaseModel):
    descriptors: list[list[float]] = Field(min_length=MIN_SAMPLES, max_length=MAX_SAMPLES)


class FaceRegister(FaceSamples):
    name: str = Field(default="", max_length=40)


def clean_samples(descriptors: list[list[float]]) -> list[list[float]]:
    for vector in descriptors:
        if len(vector) != DESCRIPTOR_SIZE or not all(math.isfinite(x) and abs(x) < 4 for x in vector):
            raise HTTPException(422, "That face data is not valid.")
    return descriptors


def centroid(vectors: list[list[float]]) -> list[float]:
    return [sum(column) / len(vectors) for column in zip(*vectors)]


def clean_name(raw: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s'-]", "", raw or "", flags=re.UNICODE)).strip()[:40]


def best_match(probes: list[list[float]], profiles: list[tuple[int, list[list[float]]]], threshold: float):
    """Returns (user_id, mean distance) when enough probe frames agree on ONE registered person, else None.

    A frame "votes" for the registered person whose closest stored print is within the threshold. The sign-in succeeds only when
    more than half of the frames vote and they all name the same person, so one lucky frame or a blend of two faces is rejected.
    """
    votes: dict[int, list[float]] = {}
    for probe in probes:
        closest = min(((min(math.dist(probe, stored) for stored in prints), user_id) for user_id, prints in profiles), default=None)
        if closest and closest[0] <= threshold: votes.setdefault(closest[1], []).append(closest[0])
    if not votes: return None
    user_id, distances = max(votes.items(), key=lambda item: len(item[1]))
    if len(distances) * 2 <= len(probes) or sum(len(v) for v in votes.values()) != len(distances): return None
    return user_id, sum(distances) / len(distances)


class AttemptLimiter:
    """Stops someone from trying faces or random face data again and again (in memory, per client address)."""
    def __init__(self, limit=12, window=300.0):
        self.limit, self.window, self.failures, self.lock = limit, window, {}, threading.Lock()
    def check(self, key: str):
        now = time.monotonic()
        with self.lock:
            recent = [t for t in self.failures.get(key, []) if now - t < self.window]
            self.failures[key] = recent
            if len(recent) >= self.limit: raise HTTPException(429, "Too many face sign-in attempts. Please wait a few minutes and try again.")
    def fail(self, key: str):
        with self.lock: self.failures.setdefault(key, []).append(time.monotonic())
    def reset(self, key: str):
        with self.lock: self.failures.pop(key, None)


def build_face_router(*, get_session, User, LearnerProfile, create_token, role_of, password_hash) -> APIRouter:
    router = APIRouter(prefix="/api/face", tags=["face sign-in"])
    limiter = AttemptLimiter()
    session_dep = Depends(get_session)

    def client_key(request: Request) -> str:
        return request.client.host if request.client else "unknown"

    def stored_profiles(session: Session):
        return [(row.user_id, json.loads(row.descriptors_json)) for row in session.exec(select(FaceProfile)).all()]

    def session_for(user, name: str, new: bool = False):
        return {"access_token": create_token(user), "token_type": "bearer", "role": role_of(user), "name": name, "new": new}

    @router.post("/login")
    def face_login(payload: FaceSamples, request: Request, session: Session = session_dep):
        key = client_key(request)
        limiter.check(key)
        probes = clean_samples(payload.descriptors)
        found = best_match(probes, stored_profiles(session), match_threshold())
        user = session.get(User, found[0]) if found else None
        if not user:
            limiter.fail(key)
            raise HTTPException(401, "I do not recognise this face.")
        limiter.reset(key)
        profile = session.exec(select(FaceProfile).where(FaceProfile.user_id == user.id)).first()
        return session_for(user, profile.display_name if profile else "")

    @router.post("/register", status_code=201)
    def face_register(payload: FaceRegister, request: Request, session: Session = session_dep):
        key = client_key(request)
        limiter.check(key)
        samples = clean_samples(payload.descriptors)
        middle = centroid(samples)
        if any(math.dist(sample, middle) > 0.4 for sample in samples):  # the frames must show one steady face
            raise HTTPException(422, "The camera did not see one steady face. Please look straight at it and try again.")
        if best_match(samples, stored_profiles(session), match_threshold()):
            limiter.fail(key)
            raise HTTPException(409, "This face is already registered. Look at the camera to sign in.")
        limiter.fail(key)  # registering counts against the same limit, so nobody can mass-create accounts
        user = User(email=f"face-{secrets.token_hex(8)}@{FACE_EMAIL_DOMAIN}", password_hash=password_hash.hash(secrets.token_urlsafe(32)))  # nobody knows this password
        session.add(user); session.commit(); session.refresh(user)
        session.add(LearnerProfile(user_id=user.id))
        name = clean_name(payload.name)
        session.add(FaceProfile(user_id=user.id, descriptors_json=json.dumps([[round(x, 5) for x in v] for v in samples]), display_name=name))
        session.commit()
        return session_for(user, name, new=True)

    return router
