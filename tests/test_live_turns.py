"""Regression tests for the live tutor session using a fake that behaves like the REAL google-genai AsyncSession:
receive() ends after every completed model turn. (The earlier fakes streamed forever, which hid a bug where the
tutor answered once and then the whole session was torn down: 'stuck on thinking', navigation never firing.)"""
import asyncio
import base64
import json
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlmodel import SQLModel, create_engine

from app import main
from test_api import FakeGeminiClient


class TurnBoundSession:
    def __init__(self, script=None):
        self.responses = asyncio.Queue()
        self.inputs, self.tool_responses, self.turn = [], [], 0
        self.script = script or {}

    async def receive(self):
        while True:
            item = await self.responses.get()
            if item is None:  # the server closed the stream
                return
            yield item
            content = getattr(item, "server_content", None)
            if content is not None and getattr(content, "turn_complete", False):
                return

    def _turn(self):
        self.turn += 1
        n = self.turn
        events = self.script.get(n) or []
        for event in events:
            self.responses.put_nowait(event)
        if not any(getattr(e, "server_content", None) and getattr(e.server_content, "turn_complete", False) for e in events):
            part = SimpleNamespace(inline_data=SimpleNamespace(data=f"turn{n}".encode()))
            self.responses.put_nowait(SimpleNamespace(server_content=SimpleNamespace(
                model_turn=SimpleNamespace(parts=[part]), input_transcription=None, output_transcription=SimpleNamespace(text=f"answer {n}"), interrupted=False, turn_complete=False),
                session_resumption_update=None, go_away=None, tool_call=None))
            self.responses.put_nowait(SimpleNamespace(server_content=SimpleNamespace(model_turn=None, input_transcription=None, output_transcription=None, interrupted=False, turn_complete=True),
                                                      session_resumption_update=None, go_away=None, tool_call=None))

    async def send_realtime_input(self, **kwargs):
        self.inputs.append(kwargs)
        if "audio" in kwargs or "text" in kwargs:
            self._turn()

    async def send_tool_response(self, function_responses):
        self.tool_responses.extend(function_responses)
        self._turn()  # after a tool result the model speaks its next part of the turn

    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return False


def call(id_, name, **args): return SimpleNamespace(id=id_, name=name, args=args)


def tool_turn(*calls):
    return [SimpleNamespace(server_content=None, session_resumption_update=None, go_away=None, tool_call=SimpleNamespace(function_calls=list(calls)))]


@pytest.fixture
def client(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'turns.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "JWT_SECRET", "test-secret-with-at-least-thirty-two-bytes")
    monkeypatch.setenv("TEACHER_EMAILS", "teacher@example.com")
    monkeypatch.setenv("RUNNER_MODE", "local")
    SQLModel.metadata.create_all(engine)
    return TestClient(main.app)


def account(client, email="turns@example.com"):
    body = {"email": email, "password": "safe-password-123"}
    response = client.post("/api/register", json=body)
    if response.status_code != 201: response = client.post("/api/login", json=body)
    return response.json()["access_token"]


def connect(client, monkeypatch, session, email="turns@example.com"):
    token = account(client, email)
    fake = FakeGeminiClient()
    fake.session = session
    monkeypatch.setattr(main, "gemini_key", lambda: "test-gemini-key")
    monkeypatch.setattr(main, "gemini_live_client", lambda: fake)
    main.gemini_resume_handles.clear()
    return client.websocket_connect(f"/ws/gemini/live?token={token}")


AUDIO = {"type": "audio", "data": base64.b64encode(b"\x01\x00\x02\x00").decode("ascii")}


def read_until(ws, kind, limit=12):
    seen = []
    for _ in range(limit):
        message = ws.receive_json()
        seen.append(message["type"])
        if message["type"] == kind:
            return message, seen
    raise AssertionError(f"never received {kind}; saw {seen}")


def test_tutor_keeps_answering_turn_after_turn_on_the_same_session(client, monkeypatch):
    session = TurnBoundSession()
    with connect(client, monkeypatch, session) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        for expected in (1, 2, 3):
            ws.send_json(AUDIO)
            audio, _ = read_until(ws, "audio")
            assert base64.b64decode(audio["data"]) == f"turn{expected}".encode()
            read_until(ws, "turn_complete")
        ws.send_json({"type": "ping"})
        assert read_until(ws, "pong")[0]["type"] == "pong"  # the session is still open after three answers
        ws.send_json({"type": "stop"})


def test_typed_question_and_face_greeting_reach_the_same_tutor(client, monkeypatch):
    session = TurnBoundSession()
    with connect(client, monkeypatch, session) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        ws.send_json({"type": "greet", "reason": "face"})
        read_until(ws, "turn_complete")
        ws.send_json({"type": "text", "text": "What is a variable?"})
        read_until(ws, "turn_complete")
        ws.send_json({"type": "text", "text": "   "})          # blank input is ignored
        ws.send_json({"type": "greet"})
        read_until(ws, "turn_complete")
        ws.send_json({"type": "stop"})
    texts = [item["text"] for item in session.inputs if "text" in item]
    assert texts[0] == main.FACE_GREET_TEXT and "say hello" in texts[0].lower() and "what they want to learn today" in texts[0]
    assert texts[1] == "The student typed this question instead of speaking it: What is a variable?"
    assert texts[2] == main.GREET_TEXT and len(texts) == 3


def test_navigation_still_works_on_the_second_turn(client, monkeypatch):
    call = SimpleNamespace(id="n1", name="open_page", args={"page": "courses"})
    session = TurnBoundSession(script={2: tool_turn(call)})
    with connect(client, monkeypatch, session) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        ws.send_json(AUDIO)                                     # turn 1: ordinary answer, ends the first receive() cycle
        read_until(ws, "turn_complete")
        ws.send_json(AUDIO)                                     # turn 2: the student asks to open the courses
        action, _ = read_until(ws, "action")
        assert action == {"type": "action", "id": "n1", "name": "open_page", "args": {"page": "courses"}}
        ws.send_json({"type": "action_result", "id": "n1", "ok": True, "message": "The course list page is now open."})
        read_until(ws, "turn_complete")                         # the tutor speaks after the result
        ws.send_json({"type": "stop"})
    assert session.tool_responses[0].response == {"ok": True, "result": "The course list page is now open."}


def test_a_crashing_action_is_still_answered_so_the_turn_never_hangs(client, monkeypatch):
    def explode(user_id): raise RuntimeError("database offline")
    monkeypatch.setattr(main, "live_progress_for", explode)
    call = SimpleNamespace(id="p1", name="get_progress", args={})
    session = TurnBoundSession(script={1: tool_turn(call)})
    with connect(client, monkeypatch, session) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        ws.send_json(AUDIO)
        read_until(ws, "turn_complete")
        ws.send_json({"type": "stop"})
    assert session.tool_responses[0].response == {"ok": False, "result": "That action failed on the server."}


def test_a_stream_closed_by_gemini_tells_the_browser_to_reconnect(client, monkeypatch):
    session = TurnBoundSession()
    with connect(client, monkeypatch, session) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        session.responses.put_nowait(None)
        assert read_until(ws, "reconnect")[0]["type"] == "reconnect"


def test_system_instruction_describes_one_conversational_teacher(client, monkeypatch):
    session = TurnBoundSession()
    fake = None
    with connect(client, monkeypatch, session) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        ws.send_json({"type": "stop"})
    instruction = main.gemini_live_config([], "Kore", None)["system_instruction"]
    assert "one and only CodeLearn tutor" in instruction and "there is no other assistant" in instruction
    assert "short natural turns" in instruction and "wait for the student to answer" in instruction


def run_turn(client, monkeypatch, calls, answers=None, email="turns@example.com"):
    """One audio turn in which the model makes `calls`; `answers` maps an action id to the browser's reply."""
    session = TurnBoundSession(script={1: tool_turn(*calls)})
    with connect(client, monkeypatch, session, email) as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        assert ws.receive_json()["type"] == "connected"
        ws.send_json(AUDIO)
        actions = []
        for _ in range(60):
            message = ws.receive_json()
            if message["type"] == "action":
                actions.append(message)
                reply = (answers or {}).get(message["id"], {"ok": True, "message": "done"})
                ws.send_json({"type": "action_result", "id": message["id"], **reply})
            if message["type"] == "turn_complete" and len(session.tool_responses) >= len(calls): break
        ws.send_json({"type": "stop"})
    return actions, {r.id: r.response for r in session.tool_responses}


def test_new_navigation_tools_validate_arguments_before_anything_reaches_the_page(client, monkeypatch):
    calls = [call("a1", "open_chapter", chapter_id="not-a-chapter"), call("a2", "open_chapter", chapter_id="python-foundations"),
             call("a3", "set_camera_detection", enabled="yes"), call("a4", "set_camera_detection", enabled=True),
             call("a5", "open_exercise", exercise_id=999), call("a6", "get_page_info"), call("a7", "delete_everything"), call("a8", "next_chapter")]
    actions, results = run_turn(client, monkeypatch, calls)
    assert [(a["name"], a["args"]) for a in actions] == [("open_chapter", {"chapter_id": "python-foundations"}), ("set_camera_detection", {"enabled": True}), ("get_page_info", {}), ("next_chapter", {})]
    for bad in ("a1", "a3", "a5", "a7"): assert results[bad]["ok"] is False, bad
    for good in ("a2", "a4", "a6", "a8"): assert results[good]["ok"] is True, good


def test_exercise_tools_never_reveal_the_answer_and_use_real_execution(client, monkeypatch):
    teacher = {"Authorization": "Bearer " + account(client, "teacher@example.com")}
    topic_id = next(t["id"] for c in client.get("/api/teacher/curriculum", headers=teacher).json() for t in c["topics"] if t["slug"] == "python-variables")
    exercise = client.post("/api/teacher/exercises", headers=teacher, json={"topic_id": topic_id, "question": "Print the word hello", "expected_result": "hello"}).json()
    student = {"Authorization": "Bearer " + account(client)}
    _, listing = run_turn(client, monkeypatch, [call("e1", "get_exercises", lesson_id="python-variables"), call("e2", "get_exercises", lesson_id="python-loops")])
    assert json.loads(listing["e1"]["result"]) == [{"id": exercise["id"], "question": "Print the word hello", "difficulty": "beginner"}] and "no exercises" in listing["e2"]["result"]
    wrong = {"ck1-code": {"ok": True, "message": "Line 1: print('bye')"}}
    actions, results = run_turn(client, monkeypatch, [call("ck1", "check_exercise", exercise_id=exercise["id"])], wrong)
    assert actions[0]["name"] == "read_code" and actions[0]["id"] == "ck1-code"
    outcome = json.loads(results["ck1"]["result"])
    assert outcome["verdict"] == "incorrect" and outcome["output"].strip() == "bye" and "hello" not in results["ck1"]["result"].lower().replace("never reveal", "")
    right = {"ck2-code": {"ok": True, "message": "Line 1: print('hello')"}}
    _, results = run_turn(client, monkeypatch, [call("ck2", "check_exercise", exercise_id=exercise["id"])], right)
    assert json.loads(results["ck2"]["result"])["verdict"] == "passed"
    broken = {"ck3-code": {"ok": True, "message": "Line 1: print('hello'"}}
    _, results = run_turn(client, monkeypatch, [call("ck3", "check_exercise", exercise_id=exercise["id"])], broken)
    assert json.loads(results["ck3"]["result"])["verdict"] == "error"
    _, results = run_turn(client, monkeypatch, [call("ck4", "check_exercise", exercise_id=424242)])
    assert results["ck4"]["ok"] is False
    summary = client.get("/api/memory", headers=student).json()
    assert [r.split(":")[0] for r in summary["exercise_results"]] == ["incorrect", "passed", "error"]


def test_the_tutor_can_only_save_progress_when_there_is_real_evidence(client, monkeypatch):
    student = {"Authorization": "Bearer " + account(client)}
    save = lambda ident: run_turn(client, monkeypatch, [call(ident, "save_progress", lesson_id="python-variables")])[1][ident]
    assert "not opened" in save("s1")["result"] and save("s1")["ok"] is False
    client.get("/api/lessons/python-variables", headers=student)                       # the student opens the lesson
    assert "no evidence" in save("s2")["result"].lower() and client.get("/api/progress", headers=student).json()["completed_lessons"] == 0
    client.post("/api/memory/event", headers=student, json={"kind": "understood", "topic": "python-variables", "detail": "explained it back"})
    done = save("s3")
    assert done["ok"] is True and client.get("/api/progress", headers=student).json()["completed_lessons"] == 1
    other = {"Authorization": "Bearer " + account(client, "other@example.com")}
    assert client.get("/api/progress", headers=other).json()["completed_lessons"] == 0      # nobody else's record changed
    _, bad = run_turn(client, monkeypatch, [call("s4", "save_progress", lesson_id="nope")])
    assert bad["s4"]["ok"] is False


def test_exercise_detail_endpoint_hides_unpublished_content(client):
    teacher = {"Authorization": "Bearer " + account(client, "teacher@example.com")}
    student = {"Authorization": "Bearer " + account(client)}
    chapter = client.post("/api/teacher/chapters", headers=teacher, json={"title": "Hidden"}).json()
    topic = client.post("/api/teacher/topics", headers=teacher, json={"chapter_id": chapter["id"], "title": "Secret lesson"}).json()
    exercise = client.post("/api/teacher/exercises", headers=teacher, json={"topic_id": topic["id"], "question": "Secret question"}).json()
    assert client.get(f"/api/exercises/{exercise['id']}", headers=student).status_code == 404
    assert client.get("/api/exercises/424242", headers=student).status_code == 404
    first = client.get("/api/teacher/curriculum", headers=teacher).json()[0]["topics"][0]
    published = client.post("/api/teacher/exercises", headers=teacher, json={"topic_id": first["id"], "question": "Visible question"}).json()
    detail = client.get(f"/api/exercises/{published['id']}", headers=student).json()
    assert detail["question"] == "Visible question" and detail["lesson_id"] == first["slug"]
    assert client.get(f"/api/exercises/{published['id']}").status_code == 401


class FailingConnection:
    def __init__(self, exc): self.exc = exc
    async def __aenter__(self): raise self.exc
    async def __aexit__(self, *exc): return False


def failing_client(exc):
    client = FakeGeminiClient()
    client.aio = SimpleNamespace(live=SimpleNamespace(connect=lambda **kwargs: FailingConnection(exc)))
    return client


class ApiError(Exception):
    def __init__(self, code): super().__init__(f"{code} error"); self.code = code


@pytest.mark.parametrize("exc,needle,recoverable", [
    (ApiError(401), "GEMINI_API_KEY", False),           # invalid API key
    (ApiError(403), "GEMINI_API_KEY", False),
    (ApiError(404), "GEMINI_LIVE_MODEL", False),        # model not available for this key
    (ConnectionError("network is unreachable"), "internet connection", True),   # network failure
    (TimeoutError("timed out"), "internet connection", True),
])
def test_api_and_network_failures_are_explained_to_the_student_instead_of_staying_silent(client, monkeypatch, exc, needle, recoverable):
    token = account(client)
    monkeypatch.setattr(main, "gemini_key", lambda: "test-gemini-key")
    monkeypatch.setattr(main, "gemini_live_client", lambda: failing_client(exc))
    main.gemini_resume_handles.clear()
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        message, _ = read_until(ws, "error")
    assert needle in message["message"] and message["recoverable"] is recoverable


def test_a_missing_gemini_key_is_reported_clearly(client, monkeypatch):
    token = account(client)
    monkeypatch.setattr(main, "gemini_key", lambda: "")
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as ws:
        ws.send_json({"type": "context", "voice": "Kore", "history": []})
        message, _ = read_until(ws, "error")
    assert "GEMINI_API_KEY" in message["message"]
