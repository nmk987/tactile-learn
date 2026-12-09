import base64
import concurrent.futures
import json
import subprocess
import time as real_time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import SQLModel, create_engine

from app import main, runner
from test_api import FakeGeminiClient, FakeLiveSession


@pytest.fixture
def client(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'completion.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "JWT_SECRET", "test-secret-with-at-least-thirty-two-bytes")
    monkeypatch.setenv("TEACHER_EMAILS", "teacher@example.com")
    monkeypatch.setenv("RUNNER_MODE", "local")
    main.last_heartbeat.clear()
    main.review_calls.clear()
    SQLModel.metadata.create_all(engine)
    return TestClient(main.app)


def signup(client, email):
    response = client.post("/api/register", json={"email": email, "password": "safe-password-123"})
    assert response.status_code == 201
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def event(client, headers, kind, topic=None, detail=""):
    assert client.post("/api/memory/event", headers=headers, json={"kind": kind, "topic": topic, "detail": detail}).status_code == 201


# ---------------- learning time ----------------
def test_learning_time_uses_measured_gaps_and_ignores_idle_periods(client, monkeypatch):
    alice = signup(client, "alice@example.com")
    bob = signup(client, "bob@example.com")
    clock = [1000.0]
    monkeypatch.setattr(main, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    ping = lambda headers, topic=None: client.post("/api/memory/heartbeat", headers=headers, json={"topic": topic}).json()["added_seconds"]
    assert ping(alice) == 0                      # first ping only starts the clock
    clock[0] += 30; assert ping(alice, "python-variables") == 30
    clock[0] += 200; assert ping(alice) == 0     # the tab was idle or closed: nothing is credited
    clock[0] += 60; assert ping(alice, "python-variables") == 45  # a single gap is capped
    clock[0] += 400; assert ping(bob) == 0
    summary = client.get("/api/memory", headers=alice).json()
    assert summary["minutes_spent"] == 1.2 and summary["minutes_by_lesson"] == {"Variables and data types": 1.2}
    assert client.get("/api/memory", headers=bob).json()["minutes_spent"] == 0  # separate student
    assert client.post("/api/memory/heartbeat", json={}).status_code == 401


# ---------------- adaptive engine ----------------
def test_adaptive_engine_rotates_strategies_and_remembers_what_helped(client):
    alice = signup(client, "alice@example.com")
    with main.Session(main.engine) as session:
        uid = session.exec(main.select(main.User)).first().id
        first = main.teaching_strategy(session, uid, "python-variables")
        assert first["strategy"] == "simpler" and first["next_hint_level"] == 1
        seen = [first["strategy"]]
        for _ in range(3):
            main.log_event(session, uid, "strategy_tried", "python-variables", seen[-1])
            plan = main.teaching_strategy(session, uid, "python-variables")
            seen.append(plan["strategy"])
        assert seen[:4] == ["simpler", "analogy", "example", "smaller_steps"]
        main.log_event(session, uid, "strategy_tried", "python-variables", "smaller_steps")
        exhausted = main.teaching_strategy(session, uid, "python-variables")
        assert exhausted["strategy"] == "smaller_steps" and "Every approach has been tried" in exhausted["advice"]
        main.log_event(session, uid, "understood", "python-variables", "")
        assert main.teaching_strategy(session, uid, "python-variables")["already_tried"] == []  # understanding resets the topic
        main.log_event(session, uid, "strategy_helped", "python-variables", "analogy")
        assert main.teaching_strategy(session, uid, "python-conditionals")["strategy"] == "analogy"  # what helped this student comes first
        for _ in range(2): main.log_event(session, uid, "hint_given", "python-loops", "")
        assert main.teaching_strategy(session, uid, "python-loops")["next_hint_level"] == 3
    event(client, alice, "question", "python-loops", "What is a loop?")
    event(client, alice, "question", "python-loops", "what is a loop")
    event(client, alice, "mistake", "python-loops", "forgot the colon")
    event(client, alice, "mistake", "python-loops", "wrong indentation")
    event(client, alice, "improvement", "python-loops", "used range correctly")
    event(client, alice, "position", "python-loops", "stopped before the range example")
    summary = client.get("/api/memory", headers=alice).json()
    loops_title = client.get("/api/lessons/python-loops", headers=alice).json()["title"]
    assert summary["repeated_questions"] == ["what is a loop"]          # the same question asked twice, however it was punctuated
    assert summary["struggling"] == [loops_title]                       # two mistakes on one topic
    assert summary["helpful_strategies"] == ["analogy"] and summary["recent_mistakes"] == ["forgot the colon", "wrong indentation"]
    assert summary["improvements"] == ["used range correctly"] and summary["continue_from"]["note"] == "stopped before the range example"
    context = main.student_context_text(summary)
    assert "get_teaching_strategy" in context and "stopped before the range example" in context and "analogy" in context
    assert client.post("/api/memory/event", headers=alice, json={"kind": "hint_given", "topic": "python-loops"}).status_code == 201


def test_revision_recommends_matching_exercises(client):
    alice = signup(client, "alice@example.com")
    teacher = signup(client, "teacher@example.com")
    topic_id = next(t["id"] for c in client.get("/api/teacher/curriculum", headers=teacher).json() for t in c["topics"] if t["slug"] == "python-loops")
    client.post("/api/teacher/exercises", headers=teacher, json={"topic_id": topic_id, "question": "Print 1 to 3 with a loop"})
    event(client, alice, "needs_revision", "python-loops", "range")
    summary = client.get("/api/memory", headers=alice).json()
    assert summary["recommended"]["lesson_id"] == "python-loops" and summary["recommended_exercises"] == ["Print 1 to 3 with a loop"]


# ---------------- live tutor server actions ----------------
class CallsSession(FakeLiveSession):
    def __init__(self, calls):
        super().__init__()
        self.calls, self.tool_responses = calls, []

    async def send_realtime_input(self, **kwargs):
        await self.responses.put(SimpleNamespace(server_content=None, session_resumption_update=None, go_away=None, tool_call=SimpleNamespace(function_calls=self.calls)))

    async def send_tool_response(self, function_responses):
        self.tool_responses.extend(function_responses)


def run_live(client, monkeypatch, headers, calls, expected, before_stop=None):
    fake = FakeGeminiClient()
    fake.session = CallsSession(calls)
    monkeypatch.setattr(main, "gemini_key", lambda: "test-gemini-key")
    monkeypatch.setattr(main, "gemini_live_client", lambda: fake)
    main.gemini_resume_handles.clear()
    token = headers["Authorization"].removeprefix("Bearer ")
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as websocket:
        websocket.send_json({"type": "context", "voice": "Kore", "history": [], "language": "en-IN"})
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json({"type": "audio", "data": base64.b64encode(b"\x01\x00\x02\x00").decode("ascii")})
        if before_stop: before_stop(websocket)
        for _ in range(80):
            if len(fake.session.tool_responses) >= expected: break
            real_time.sleep(0.05)
        websocket.send_json({"type": "stop"})
    return fake, {item.id: item.response for item in fake.session.tool_responses}


def call(id_, name, **args): return SimpleNamespace(id=id_, name=name, args=args)


def test_live_tutor_adaptive_actions_use_the_database_for_the_right_student(client, monkeypatch):
    alice = signup(client, "alice@example.com")
    bob = signup(client, "bob@example.com")
    calls = [call("s1", "get_teaching_strategy", lesson_id="python-variables"), call("s2", "get_teaching_strategy", lesson_id="python-variables"),
             call("s3", "record_learning_event", kind="strategy_helped", detail="analogy", lesson_id="python-variables"),
             call("s4", "record_learning_event", kind="strategy_helped", detail="telepathy"), call("s5", "record_learning_event", kind="session_start", detail="x"),
             call("s6", "get_teaching_strategy", lesson_id="not-a-lesson")]
    _, results = run_live(client, monkeypatch, alice, calls, 6)
    first, second = json.loads(results["s1"]["result"]), json.loads(results["s2"]["result"])
    assert (first["strategy"], second["strategy"]) == ("simpler", "analogy") and second["already_tried"] == ["simpler"]
    assert results["s3"]["ok"] is True and results["s4"]["ok"] is False and results["s5"]["ok"] is False and results["s6"]["ok"] is False
    assert client.get("/api/memory", headers=alice).json()["helpful_strategies"] == ["analogy"]
    assert client.get("/api/memory", headers=bob).json()["helpful_strategies"] == []   # Bob's record is untouched


def test_live_welcome_context_comes_from_the_real_student_record(client, monkeypatch):
    alice = signup(client, "alice@example.com")
    client.post("/api/lessons/python-variables/complete", headers=alice)
    event(client, alice, "needs_revision", "python-conditionals", "if else")
    fake, _ = run_live(client, monkeypatch, alice, [call("g1", "get_progress")], 1)
    instruction = fake.config["system_instruction"]
    assert "Completed 1 of 7 lessons: Variables and data types" in instruction and "Needs revision: Conditions and decisions" in instruction
    assert "never claim anything that is not listed" in instruction
    assert "get_teaching_strategy" in instruction and "propose_code" in instruction


def test_action_that_the_website_never_confirms_is_reported_as_failed(client, monkeypatch):
    alice = signup(client, "alice@example.com")
    monkeypatch.setattr(main, "LIVE_ACTION_TIMEOUT_SECONDS", 0.3)
    _, results = run_live(client, monkeypatch, alice, [call("n1", "open_page", page="workspace")], 1, before_stop=lambda ws: ws.receive_json())  # receive the action but never answer
    assert results["n1"]["ok"] is False and "did not confirm" in results["n1"]["result"]


# ---------------- curriculum import, export and mapping ----------------
SAMPLE = {"chapters": [{"title": "Unit 1: Getting started", "syllabus_ref": "Unit 1", "textbook_ref": "Verified by teacher", "learning_objectives": "Use variables",
    "topics": [{"title": "Variables", "content": "Original text", "code": "a = 1", "expected_output": "", "syllabus_ref": "1.1", "textbook_ref": "Ch 2",
                "exercises": [{"question": "Store 5 in x", "expected_result": ""}]},
               {"title": "Operators", "prerequisites": ["Variables", "Unknown topic"], "syllabus_ref": "1.2"}]}]}


def test_import_creates_drafts_reports_mapping_honestly_and_round_trips(client):
    student = signup(client, "student@example.com")
    teacher = signup(client, "teacher@example.com")
    assert client.post("/api/teacher/curriculum/import", headers=student, json=SAMPLE).status_code == 403
    assert client.get("/api/teacher/mapping", headers=student).status_code == 403
    before = client.get("/api/teacher/mapping", headers=teacher).json()
    assert before["mapped_topics"] == 0 and not before["complete"] and before["status"].startswith("Not started") and "sample content" in before["status"]
    assert {c["source"] for c in before["chapters"]} == {"built-in sample"}
    result = client.post("/api/teacher/curriculum/import", headers=teacher, json=SAMPLE)
    assert result.status_code == 201 and (result.json()["chapters"], result.json()["topics"], result.json()["exercises"]) == (1, 2, 1)
    assert result.json()["warnings"] == ["Prerequisite 'Unknown topic' of 'Operators' was not found."]
    visible = [l["title"] for c in client.get("/api/courses", headers=student).json() for l in c["lessons"]]
    assert "Variables" not in visible and "Operators" not in visible        # imported content stays draft until approved and published
    mapping = client.get("/api/teacher/mapping", headers=teacher).json()
    assert mapping["mapped_topics"] == 1 and mapping["status"].startswith("In progress")
    operators = next(t for c in mapping["chapters"] for t in c["topics"] if t["title"] == "Operators")
    assert operators["in_syllabus_not_in_textbook"] is True and operators["mapped"] is False
    exported = client.get("/api/teacher/curriculum/export", headers=teacher).json()["chapters"]
    unit = next(c for c in exported if c["title"] == "Unit 1: Getting started")
    assert [t["title"] for t in unit["topics"]] == ["Variables", "Operators"] and unit["topics"][1]["prerequisites"] == ["Variables"]
    assert unit["topics"][0]["exercises"][0]["question"] == "Store 5 in x"
    assert client.post("/api/teacher/curriculum/import", headers=teacher, json={"chapters": []}).status_code == 422
    assert client.post("/api/teacher/curriculum/import", headers=teacher, json={"chapters": [{"title": "x" * 300}]}).status_code == 422


# ---------------- recovery ----------------
def test_password_change_and_teacher_assisted_recovery(client):
    student = signup(client, "student@example.com")
    teacher = signup(client, "teacher@example.com")
    assert client.put("/api/me/password", headers=student, json={"current_password": "wrong-password", "new_password": "another-password-1"}).status_code == 401
    assert client.put("/api/me/password", headers=student, json={"current_password": "safe-password-123", "new_password": "short"}).status_code == 422
    assert client.put("/api/me/password", headers=student, json={"current_password": "safe-password-123", "new_password": "another-password-1"}).status_code == 204
    assert client.post("/api/login", json={"email": "student@example.com", "password": "safe-password-123"}).status_code == 401
    assert client.post("/api/login", json={"email": "student@example.com", "password": "another-password-1"}).status_code == 200
    student_id = client.get("/api/teacher/students", headers=teacher).json()[0]["id"]
    assert client.post(f"/api/teacher/students/{student_id}/reset-password", headers=student).status_code == 403
    reset = client.post(f"/api/teacher/students/{student_id}/reset-password", headers=teacher).json()
    assert client.post("/api/login", json={"email": "student@example.com", "password": "another-password-1"}).status_code == 401
    assert client.post("/api/login", json={"email": "student@example.com", "password": reset["temporary_password"]}).status_code == 200
    teacher_id = main.Session(main.engine).exec(main.select(main.User).where(main.User.email == "teacher@example.com")).first().id
    assert client.post(f"/api/teacher/students/{teacher_id}/reset-password", headers=teacher).status_code == 404  # teachers cannot be reset this way


# ---------------- sandbox ----------------
def test_docker_mode_builds_a_locked_down_command_and_passes_code_on_stdin(monkeypatch):
    seen = {}
    monkeypatch.setenv("RUNNER_MODE", "docker")
    monkeypatch.setattr(runner, "docker_available", lambda: True)

    def fake_run(cmd, **kwargs):
        seen["cmd"], seen["kwargs"] = cmd, kwargs
        return subprocess.CompletedProcess(cmd, 0, stdout="4\n", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)
    result = runner.run_python("import socket\nprint(2+2)")
    cmd = seen["cmd"]
    assert result["stdout"] == "4\n" and result["sandbox"] == "docker" and seen["kwargs"]["input"] == "import socket\nprint(2+2)"
    for flag in ("--network", "--read-only", "--cap-drop", "--pids-limit", "--memory", "--security-opt", "--user"):
        assert flag in cmd
    assert cmd[cmd.index("--network") + 1] == "none" and cmd[cmd.index("--cap-drop") + 1] == "ALL" and cmd[cmd.index("--user") + 1] == "65534:65534"
    assert cmd[-4:] == ["python", "-I", "-B", "-"] and runner.sandbox_status()["isolated"] is True


def test_docker_timeout_kills_the_container_and_docker_failure_never_falls_back_to_local(monkeypatch):
    monkeypatch.setenv("RUNNER_MODE", "docker")
    monkeypatch.setattr(runner, "docker_available", lambda: True)
    calls = []

    def timing_out(cmd, **kwargs):
        calls.append(cmd)
        if cmd[1] == "run": raise subprocess.TimeoutExpired(cmd, 9, output=b"partial")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", timing_out)
    result = runner.run_python("while True: pass")
    assert result["timed_out"] is True and calls[1][:2] == ["docker", "kill"] and calls[1][2] == calls[0][calls[0].index("--name") + 1]
    monkeypatch.setattr(runner.subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(cmd, 125, stdout="", stderr="daemon down"))
    failed = runner.run_python("print('should not run locally')")
    assert failed["sandbox_error"] is True and "sandbox is not available" in failed["stderr"] and failed["stdout"] == ""
    monkeypatch.setattr(runner, "docker_available", lambda: False)
    status = runner.sandbox_status()
    assert status["isolated"] is False and status["available"] is False


def test_auto_mode_is_honest_about_running_without_docker(monkeypatch):
    monkeypatch.setenv("RUNNER_MODE", "auto")
    monkeypatch.setattr(runner, "docker_available", lambda: False)
    status = runner.sandbox_status()
    assert status["mode"] == "restricted-local" and status["isolated"] is False and "NOT a security boundary" in status["message"]
    assert runner.run_python("print(1)")["sandbox"] == "restricted-local"


def test_health_reports_sandbox_and_grok_state(client):
    headers = signup(client, "student@example.com")
    body = client.get("/api/health", headers=headers).json()
    assert body["sandbox"]["isolated"] is False and "grok_configured" in body and body["grok_model"]


# ---------------- concurrency and migration ----------------
def test_simultaneous_requests_from_many_students_do_not_corrupt_records(client):
    def student(index):
        local = TestClient(main.app)
        headers = signup(local, f"s{index}@example.com")
        for _ in range(3):
            assert local.post("/api/memory/event", headers=headers, json={"kind": "question", "detail": f"q{index}"}).status_code == 201
            assert local.post("/api/lessons/python-variables/complete", headers=headers).status_code in (200, 201)
            assert local.post("/api/memory/heartbeat", headers=headers, json={}).status_code == 200
        return local.get("/api/memory", headers=headers).json()

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        summaries = list(pool.map(student, range(8)))
    assert all(s["completed_count"] == 1 and s["recent_questions"] == [f"q{i}"] * 3 for i, s in enumerate(summaries))
    with main.Session(main.engine) as session:
        assert len(session.exec(main.select(main.Chapter)).all()) == 3
        assert len(session.exec(main.select(main.LearningEvent).where(main.LearningEvent.kind == "question")).all()) == 24


def test_startup_migrates_a_database_created_before_the_new_columns(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    with engine.begin() as c:
        c.execute(text("CREATE TABLE chapter (id INTEGER PRIMARY KEY, slug VARCHAR NOT NULL, title VARCHAR NOT NULL, description VARCHAR NOT NULL, category VARCHAR NOT NULL, level VARCHAR NOT NULL, duration VARCHAR NOT NULL, learning_objectives VARCHAR NOT NULL, textbook_ref VARCHAR NOT NULL, syllabus_ref VARCHAR NOT NULL, order_index INTEGER NOT NULL, published BOOLEAN NOT NULL)"))
        c.execute(text("CREATE TABLE topic (id INTEGER PRIMARY KEY, slug VARCHAR NOT NULL, chapter_id INTEGER NOT NULL, title VARCHAR NOT NULL, summary VARCHAR NOT NULL, content VARCHAR NOT NULL, code VARCHAR NOT NULL, expected_output VARCHAR NOT NULL, task VARCHAR NOT NULL, duration VARCHAR NOT NULL, difficulty VARCHAR NOT NULL, prerequisites VARCHAR NOT NULL, assessment_criteria VARCHAR NOT NULL, review_status VARCHAR NOT NULL, order_index INTEGER NOT NULL, published BOOLEAN NOT NULL)"))
        c.execute(text("INSERT INTO chapter VALUES (1,'python-foundations','Python Foundations','','Programming','Beginner','','','','',0,1)"))
        c.execute(text("INSERT INTO chapter VALUES (2,'my-own-chapter','Mine','','Programming','Beginner','','','','',1,0)"))
    main.startup()
    with engine.begin() as c:
        topic_columns = {row[1] for row in c.execute(text("PRAGMA table_info(topic)"))}
        sources = dict(c.execute(text("SELECT slug, source FROM chapter")).all())
    assert {"textbook_ref", "syllabus_ref"} <= topic_columns
    assert sources == {"python-foundations": "built-in sample", "my-own-chapter": "teacher"}   # existing teacher content is not relabelled
    main.startup()  # running it twice is harmless


def test_grok_model_listing_confirms_whether_the_configured_model_exists(monkeypatch):
    import asyncio
    import httpx
    from app import grok
    monkeypatch.setenv("GROK_API_KEY", "xai-test-key")
    seen = {}

    def handler(request):
        seen["auth"], seen["url"] = request.headers["authorization"], str(request.url)
        return httpx.Response(200, json={"data": [{"id": "grok-4.7"}, {"id": "grok-4.5"}]})

    monkeypatch.setattr(grok, "_transport", httpx.MockTransport(handler))
    assert asyncio.run(grok.list_models()) == ["grok-4.5", "grok-4.7"]
    assert seen == {"auth": "Bearer xai-test-key", "url": "https://api.x.ai/v1/models"}
    monkeypatch.setattr(grok, "_transport", httpx.MockTransport(lambda request: httpx.Response(401, json={})))
    with pytest.raises(grok.GrokError, match="rejected the API key"):
        asyncio.run(grok.list_models())
    monkeypatch.delenv("GROK_API_KEY")
    with pytest.raises(grok.GrokError, match="not configured"):
        asyncio.run(grok.list_models())
