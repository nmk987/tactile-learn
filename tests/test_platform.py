import asyncio
import httpx
import pytest
from fastapi.testclient import TestClient
from sqlmodel import SQLModel, create_engine

from app import grok, main, runner


@pytest.fixture
def client(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'platform.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "JWT_SECRET", "test-secret-with-at-least-thirty-two-bytes")
    monkeypatch.setenv("TEACHER_EMAILS", "teacher@example.com")
    main.passkey_challenges.clear()
    main.review_calls.clear()
    SQLModel.metadata.create_all(engine)
    return TestClient(main.app)


def signup(client, email):
    response = client.post("/api/register", json={"email": email, "password": "safe-password-123"})
    assert response.status_code == 201
    return {"Authorization": f"Bearer {response.json()['access_token']}"}, response.json()["role"]


def test_roles_and_teacher_only_routes(client):
    student, student_role = signup(client, "student@example.com")
    teacher, teacher_role = signup(client, "teacher@example.com")
    assert (student_role, teacher_role) == ("student", "teacher")
    assert client.get("/api/me", headers=student).json()["role"] == "student"
    for method, path in [("get", "/api/teacher/curriculum"), ("get", "/api/teacher/students"), ("post", "/api/teacher/chapters"), ("get", "/api/teacher/materials")]:
        assert getattr(client, method)(path, headers=student).status_code == 403
    assert client.get("/api/teacher/curriculum", headers=teacher).status_code == 200
    assert client.get("/api/teacher/curriculum").status_code == 401


def test_teacher_curriculum_workflow_controls_what_students_see(client):
    student, _ = signup(client, "student@example.com")
    teacher, _ = signup(client, "teacher@example.com")
    before = client.get("/api/courses", headers=student).json()
    assert sum(course["lesson_count"] for course in before) == 7  # built-in content is seeded as published
    chapter = client.post("/api/teacher/chapters", headers=teacher, json={"title": "Chapter One: Basics", "textbook_ref": "Verified by teacher"}).json()
    assert chapter["published"] is False
    topic = client.post("/api/teacher/topics", headers=teacher, json={"chapter_id": chapter["id"], "title": "Print statements", "content": "Original explanation."}).json()
    assert client.post("/api/teacher/exercises", headers=teacher, json={"topic_id": topic["id"], "question": "Print hello", "expected_result": "hello"}).status_code == 201
    visible = [lesson["id"] for course in client.get("/api/courses", headers=student).json() for lesson in course["lessons"]]
    assert topic["slug"] not in visible  # drafts never reach students
    assert client.get(f"/api/lessons/{topic['slug']}", headers=student).status_code == 404
    assert client.put(f"/api/teacher/topics/{topic['id']}/publish", headers=teacher, json={"published": True}).status_code == 409  # must be approved first
    assert client.put(f"/api/teacher/topics/{topic['id']}/review", headers=teacher, json={"status": "approved"}).status_code == 200
    assert client.put(f"/api/teacher/topics/{topic['id']}/publish", headers=teacher, json={"published": True}).status_code == 200
    assert client.put(f"/api/teacher/chapters/{chapter['id']}/publish", headers=teacher, json={"published": True}).status_code == 200
    assert client.get(f"/api/lessons/{topic['slug']}", headers=student).status_code == 200
    exercise = client.get(f"/api/lessons/{topic['slug']}/exercises", headers=student).json()[0]
    assert client.post(f"/api/exercises/{exercise['id']}/submit", headers=student, json={"code": "print('hello')"}).json()["result"] == "passed"
    assert client.post(f"/api/exercises/{exercise['id']}/submit", headers=student, json={"code": "print('bye')"}).json()["result"] == "incorrect"
    assert client.put(f"/api/teacher/topics/{topic['id']}/publish", headers=teacher, json={"published": False}).status_code == 200
    assert client.get(f"/api/lessons/{topic['slug']}", headers=student).status_code == 404
    assert client.delete(f"/api/teacher/topics/{topic['id']}", headers=teacher).status_code == 400  # deletion needs explicit confirmation
    assert client.delete(f"/api/teacher/topics/{topic['id']}?confirm=true", headers=teacher).status_code == 204


def test_topic_reorder_and_edit_requires_review_again(client):
    teacher, _ = signup(client, "teacher@example.com")
    chapter = client.post("/api/teacher/chapters", headers=teacher, json={"title": "Order"}).json()
    ids = [client.post("/api/teacher/topics", headers=teacher, json={"chapter_id": chapter["id"], "title": f"T{i}"}).json()["id"] for i in range(3)]
    assert client.post(f"/api/teacher/chapters/{chapter['id']}/reorder", headers=teacher, json={"topic_ids": ids[:2]}).status_code == 422
    assert client.post(f"/api/teacher/chapters/{chapter['id']}/reorder", headers=teacher, json={"topic_ids": list(reversed(ids))}).status_code == 200
    topics = [t for c in client.get("/api/teacher/curriculum", headers=teacher).json() if c["id"] == chapter["id"] for t in c["topics"]]
    assert [t["id"] for t in topics] == list(reversed(ids))
    client.put(f"/api/teacher/topics/{ids[0]}/review", headers=teacher, json={"status": "approved"})
    client.put(f"/api/teacher/topics/{ids[0]}/publish", headers=teacher, json={"published": True})
    edited = client.put(f"/api/teacher/topics/{ids[0]}", headers=teacher, json={"title": "Edited"}).json()
    assert edited["published"] is False and edited["review_status"] == "draft"


def test_student_memory_is_private_persistent_and_truthful(client):
    alice, _ = signup(client, "alice@example.com")
    bob, _ = signup(client, "bob@example.com")
    assert client.get("/api/memory", headers=alice).json()["last_opened"] is None
    client.get("/api/lessons/python-variables", headers=alice)
    client.post("/api/lessons/python-variables/complete", headers=alice)
    client.post("/api/memory/event", headers=alice, json={"kind": "question", "topic": "python-variables", "detail": "What is a string?"})
    client.post("/api/memory/event", headers=alice, json={"kind": "needs_revision", "topic": "python-conditionals", "detail": "if/else"})
    summary = client.get("/api/memory", headers=alice).json()
    assert summary["completed"] == ["Variables and data types"] and summary["last_opened"] == "Variables and data types"
    assert summary["needs_revision"] == ["Conditions and decisions"] and summary["recent_questions"] == ["What is a string?"]
    assert summary["recommended"]["lesson_id"] == "python-conditionals" and "revision" in summary["recommended"]["reason"]
    client.post("/api/memory/event", headers=alice, json={"kind": "understood", "topic": "python-conditionals"})
    assert client.get("/api/memory", headers=alice).json()["needs_revision"] == []
    bob_summary = client.get("/api/memory", headers=bob).json()
    assert bob_summary["completed"] == [] and bob_summary["recent_questions"] == [] and bob_summary["last_opened"] is None
    assert client.post("/api/memory/event", headers=alice, json={"kind": "session_start"}).status_code == 422  # clients cannot forge system events
    assert client.post("/api/memory/event", headers=alice, json={"kind": "question", "topic": "nope"}).status_code == 404
    assert "no recorded learning" in main.student_context_text(bob_summary)
    teacher, _ = signup(client, "teacher@example.com")
    assert client.get("/api/memory", headers=teacher).status_code == 200
    listing = client.get("/api/teacher/students", headers=teacher).json()
    assert {item["email"] for item in listing} == {"alice@example.com", "bob@example.com"}
    assert all("password" not in str(item) for item in listing)


def test_deleting_account_removes_learning_memory(client):
    alice, _ = signup(client, "alice@example.com")
    client.post("/api/memory/event", headers=alice, json={"kind": "question", "detail": "x"})
    assert client.delete("/api/me", headers=alice).status_code == 204
    with main.Session(main.engine) as session:
        assert session.exec(main.select(main.LearningEvent)).all() == []


def test_unpublished_lessons_are_not_counted_in_progress(client):
    student, _ = signup(client, "student@example.com")
    teacher, _ = signup(client, "teacher@example.com")
    client.post("/api/lessons/python-loops/complete", headers=student)
    assert client.get("/api/progress", headers=student).json()["completed_lessons"] == 1
    topic_id = next(t["id"] for c in client.get("/api/teacher/curriculum", headers=teacher).json() for t in c["topics"] if t["slug"] == "python-loops")
    client.put(f"/api/teacher/topics/{topic_id}/publish", headers=teacher, json={"published": False})
    progress = client.get("/api/progress", headers=student).json()
    assert progress["completed_lessons"] == 0 and progress["total_lessons"] == 6


def test_runner_blocks_dangerous_code_and_limits_runtime():
    assert runner.run_python("print('hi')")["stdout"] == "hi\n"
    assert runner.run_python("import socket")["blocked"] is True
    assert runner.run_python("import os\nos.system('echo x')")["blocked"] is True
    assert runner.run_python("eval('1')")["blocked"] is True
    assert runner.run_python("x = ")["return_code"] != 0  # syntax errors come from Python itself
    slow = runner.run_python("while True:\n    pass")
    assert slow["timed_out"] is True or slow["return_code"] not in (0, None)


def grok_transport(handler):
    return httpx.MockTransport(handler)


def test_grok_review_uses_backend_key_and_validates_response(client, monkeypatch):
    student, _ = signup(client, "student@example.com")
    seen = {}

    def handler(request):
        seen["auth"] = request.headers["authorization"]
        seen["body"] = request.content.decode()
        return httpx.Response(200, json={"choices": [{"message": {"content": "The code has a syntax error on line one."}}]})

    monkeypatch.setattr(grok, "_transport", grok_transport(handler))
    monkeypatch.setenv("GROK_API_KEY", "xai-test-key")
    response = client.post("/api/review", headers=student, json={"code": "x = "})
    assert response.status_code == 200 and "syntax error" in response.json()["review"]
    assert response.json()["run"]["return_code"] != 0  # the reviewer is given the real execution result
    assert seen["auth"] == "Bearer xai-test-key" and "Actual result of running it" in seen["body"]
    assert "xai-test-key" not in response.text


def test_grok_errors_are_explained_and_missing_key_is_not_faked(client, monkeypatch):
    student, _ = signup(client, "student@example.com")
    monkeypatch.delenv("GROK_API_KEY", raising=False)
    monkeypatch.delenv("XAI_API_KEY", raising=False)
    missing = client.post("/api/review", headers=student, json={"code": "print(1)"})
    assert missing.status_code == 503 and "GROK_API_KEY" in missing.json()["detail"]
    monkeypatch.setenv("GROK_API_KEY", "xai-test-key")
    monkeypatch.setattr(grok, "_transport", grok_transport(lambda request: httpx.Response(401, json={})))
    assert "rejected the API key" in client.post("/api/review", headers=student, json={"code": "print(1)"}).json()["detail"]
    monkeypatch.setattr(grok, "_transport", grok_transport(lambda request: httpx.Response(404, json={})))
    assert "GROK_MODEL" in client.post("/api/review", headers=student, json={"code": "print(1)"}).json()["detail"]
    assert client.post("/api/review", json={"code": "print(1)"}).status_code == 401


def test_review_is_rate_limited(client, monkeypatch):
    student, _ = signup(client, "student@example.com")
    monkeypatch.setenv("GROK_API_KEY", "xai-test-key")
    monkeypatch.setattr(grok, "_transport", grok_transport(lambda request: httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})))
    codes = [client.post("/api/review", headers=student, json={"code": "print(1)"}).status_code for _ in range(10)]
    assert codes[:8] == [200] * 8 and codes[8:] == [429, 429]


def test_passkey_options_and_challenge_handling(client):
    student, _ = signup(client, "student@example.com")
    options = client.post("/api/passkey/register/options", headers=student).json()
    assert options["rp"]["id"] == "localhost" and options["user"]["name"] == "student@example.com" and options["challenge"]
    assert client.post("/api/passkey/register/options").status_code == 401
    bad = client.post("/api/passkey/register/verify", headers=student, json={"credential": {"id": "x"}})
    assert bad.status_code == 400  # garbage credentials are rejected, never stored
    assert client.post("/api/passkey/register/verify", headers=student, json={"credential": {"id": "x"}}).status_code == 400  # challenge is single use
    login = client.post("/api/passkey/login/options", json={"email": "student@example.com"}).json()
    assert login["challenge_id"] and login["options"]["rpId"] == "localhost"
    assert client.post("/api/passkey/login/verify", json={"challenge_id": login["challenge_id"], "credential": {"id": "unknown"}}).status_code == 401
    assert client.post("/api/passkey/login/verify", json={"challenge_id": "expired", "credential": {"id": "unknown"}}).status_code == 400
    assert client.get("/api/passkeys", headers=student).json() == {"count": 0}


def test_live_tools_cover_navigation_dictation_memory_and_review(client):
    names = {item["name"] for item in main.live_tools()[0]["function_declarations"]}
    assert {"open_page", "propose_code", "insert_proposed_code", "go_to_line", "read_lines", "review_code", "record_learning_event", "get_learning_history"} <= names
    assert main.LIVE_SERVER_ACTIONS.isdisjoint(main.LIVE_BROWSER_ACTIONS)


def test_concurrent_first_requests_seed_the_curriculum_once(tmp_path, monkeypatch):
    import threading
    engine = create_engine(f"sqlite:///{tmp_path / 'race.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    SQLModel.metadata.create_all(engine)
    errors = []

    def first_request():
        try:
            with main.Session(engine) as session:
                main.curriculum(session)
        except Exception as exc:  # pragma: no cover - failure path
            errors.append(exc)

    threads = [threading.Thread(target=first_request) for _ in range(8)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert errors == []
    with main.Session(engine) as session:
        assert len(session.exec(main.select(main.Chapter)).all()) == 3 and len(session.exec(main.select(main.Topic)).all()) == 7
