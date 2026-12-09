import time
import base64
import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from starlette.websockets import WebSocketDisconnect
from fastapi.testclient import TestClient
from sqlmodel import SQLModel, create_engine

from app import main


class FakeCompletions:
    last_kwargs = None

    def create(self, **kwargs):
        self.last_kwargs = kwargs
        assert kwargs["model"] == main.GROQ_MODEL
        assert kwargs["max_tokens"] == 1024
        if main.GROQ_MODEL.startswith("openai/gpt-oss"):
            assert kwargs["extra_body"] == {"reasoning_effort": "low"}
        else:
            assert "extra_body" not in kwargs
        return type("Response", (), {"choices": [type("Choice", (), {"message": type("Message", (), {"content": "First short sentence. Second short sentence. Third short sentence. Fourth sentence."})()})()]})()


class FakeGroq:
    chat = type("Chat", (), {"completions": FakeCompletions()})()


class FakeLiveSession:
    def __init__(self):
        self.audio = []
        self.responses = asyncio.Queue()

    async def send_realtime_input(self, **kwargs):
        self.audio.append(kwargs["audio"])
        for response in live_responses():
            await self.responses.put(response)

    async def receive(self):
        while True:
            yield await self.responses.get()


def live_responses():
    def server_content(**overrides):
        fields = {
            "input_transcription": None,
            "output_transcription": None,
            "interrupted": False,
            "model_turn": None,
            "turn_complete": False,
        }
        fields.update(overrides)
        return SimpleNamespace(**fields)

    yield SimpleNamespace(
        server_content=server_content(),
        session_resumption_update=SimpleNamespace(resumable=True, new_handle="test-resume-handle"),
        go_away=None,
    )
    yield SimpleNamespace(
        server_content=server_content(input_transcription=SimpleNamespace(text="What is a variable?")),
        session_resumption_update=None,
        go_away=None,
    )
    yield SimpleNamespace(server_content=server_content(interrupted=True), session_resumption_update=None, go_away=None)
    yield SimpleNamespace(
        server_content=server_content(output_transcription=SimpleNamespace(text="A variable stores a value.")),
        session_resumption_update=None,
        go_away=None,
    )
    yield SimpleNamespace(
        server_content=server_content(model_turn=SimpleNamespace(parts=[
            SimpleNamespace(inline_data=SimpleNamespace(data=b"\x01\x00\x02\x00"))
        ])),
        session_resumption_update=None,
        go_away=None,
    )
    yield SimpleNamespace(server_content=server_content(turn_complete=True), session_resumption_update=None, go_away=None)


class FakeLiveConnection:
    def __init__(self, client):
        self.client = client

    async def __aenter__(self):
        return self.client.session

    async def __aexit__(self, *_):
        return False


class FakeGeminiClient:
    def __init__(self):
        self.session = FakeLiveSession()
        self.config = None
        self.model = None
        self.closed = False
        self.aio = SimpleNamespace(live=SimpleNamespace(connect=self.connect))

    def connect(self, model, config):
        self.model = model
        self.config = config
        return FakeLiveConnection(self)

    def close(self):
        self.closed = True


def client_for(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "JWT_SECRET", "test-secret-with-at-least-thirty-two-bytes")
    main.pairings.clear()
    main.phone_sockets.clear()
    SQLModel.metadata.create_all(engine)
    return TestClient(main.app)


def register(client):
    response = client.post("/api/register", json={"email": "learner@example.com", "password": "safe-password-123"})
    assert response.status_code == 201
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def test_api_routes_require_authentication(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    assert client.get("/api/courses").status_code == 401
    assert client.post("/api/run", json={"code": "print(1)"}).status_code == 401


def test_fastapi_serves_the_vanilla_frontend_and_live_audio_assets():
    client = TestClient(main.app)
    page = client.get("/")
    assert page.status_code == 200
    assert "/static/gemini-live.js" in page.text
    assert "/static/app.js" in page.text
    assert client.get("/static/gemini-live.js").status_code == 200
    assert client.get("/static/gemini-live-worklet.js").status_code == 200


def test_progress_is_isolated_per_user(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    first = register(client)
    client.post("/api/lessons/python-variables/complete", headers=first)
    second = client.post("/api/register", json={"email": "other@example.com", "password": "safe-password-456"})
    second_headers = {"Authorization": f"Bearer {second.json()['access_token']}"}
    assert client.get("/api/progress", headers=first).json()["completed_lessons"] == 1
    assert client.get("/api/progress", headers=second_headers).json()["completed_lessons"] == 0


def test_tutor_uses_mocked_groq(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    headers = register(client)
    monkeypatch.setattr(main, "groq_client", lambda: FakeGroq())
    answer = client.post("/api/ask", headers=headers, json={
        "question": "What about the second one?",
        "history": [{"question": "What is a variable?", "answer": "A variable stores a value."}],
    })
    assert answer.status_code == 200
    assert answer.json()["answer"].startswith("First short")
    assert "Fourth" not in answer.json()["answer"]
    sent_messages = FakeGroq.chat.completions.last_kwargs["messages"]
    assert any("A variable stores a value." in message["content"] for message in sent_messages)


def test_tutor_rejects_more_than_eight_history_turns(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    headers = register(client)
    history = [{"question": f"Question {index}", "answer": f"Answer {index}"} for index in range(9)]
    response = client.post("/api/ask", headers=headers, json={"question": "Follow up", "history": history})
    assert response.status_code == 422


def test_live_websocket_requires_gemini_key(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    headers = register(client)
    monkeypatch.setattr(main, "gemini_key", lambda: "")
    token = headers["Authorization"].removeprefix("Bearer ")
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as websocket:
        message = websocket.receive_json()
        assert message["type"] == "error"
        assert message["recoverable"] is False
        assert "GEMINI_API_KEY" in message["message"]
        with pytest.raises(WebSocketDisconnect):
            websocket.receive_json()


def test_live_websocket_streams_audio_interrupts_and_preserves_context(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    headers = register(client)
    fake_gemini = FakeGeminiClient()
    monkeypatch.setattr(main, "gemini_key", lambda: "test-gemini-key")
    monkeypatch.setattr(main, "gemini_live_client", lambda: fake_gemini)
    token = headers["Authorization"].removeprefix("Bearer ")
    main.gemini_resume_handles.clear()
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as websocket:
        websocket.send_json({
            "type": "context",
            "voice": "Puck",
            "history": [{"question": "What is a variable?", "answer": "It stores a value."}],
            "coding_context": {"lesson": "Python variables", "code": "name = 'Sam'"},
        })
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json({"type": "audio", "data": base64.b64encode(b"\x01\x00\x02\x00").decode("ascii")})
        events = [websocket.receive_json() for _ in range(5)]
        assert [event["type"] for event in events] == [
            "input_transcription",
            "interrupted",
            "output_transcription",
            "audio",
            "turn_complete",
        ]
        assert events[0]["text"] == "What is a variable?"
        assert events[1]["type"] == "interrupted"
        assert events[2]["text"] == "A variable stores a value."
        assert events[3]["data"] == base64.b64encode(b"\x01\x00\x02\x00").decode("ascii")
        websocket.send_json({"type": "stop"})
    assert fake_gemini.model == main.GEMINI_LIVE_MODEL
    assert fake_gemini.config["speech_config"]["voice_config"]["prebuilt_voice_config"]["voice_name"] == "Puck"
    assert "It stores a value." in fake_gemini.config["system_instruction"]
    assert "Python variables" in fake_gemini.config["system_instruction"]
    assert "name = 'Sam'" in fake_gemini.config["system_instruction"]
    assert fake_gemini.session.audio[0].data == b"\x01\x00\x02\x00"
    assert main.gemini_resume_handles[1] == "test-resume-handle"
    assert fake_gemini.closed
    resumed_gemini = FakeGeminiClient()
    monkeypatch.setattr(main, "gemini_live_client", lambda: resumed_gemini)
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as websocket:
        websocket.send_json({"type": "context", "voice": "Kore", "history": []})
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json({"type": "stop"})
    assert resumed_gemini.config["session_resumption"] == {"handle": "test-resume-handle"}
    assert resumed_gemini.closed


def test_live_config_restores_resume_handle_and_limits_context(tmp_path, monkeypatch):
    client_for(tmp_path, monkeypatch)
    history = [{"question": f"Question {index}", "answer": f"Answer {index}"} for index in range(10)]
    config = main.gemini_live_config(history, "Kore", "resume-handle")
    parsed = main.types.LiveConnectConfig.model_validate(config)
    assert config["session_resumption"] == {"handle": "resume-handle"}
    assert parsed.response_modalities == [main.types.Modality.AUDIO]
    assert parsed.speech_config.voice_config.prebuilt_voice_config.voice_name == "Kore"
    assert "Question 0" not in config["system_instruction"]
    assert "Question 2" in config["system_instruction"]
    assert "Question 9" in config["system_instruction"]


def test_pairing_code_is_six_digits_and_expires(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    headers = register(client)
    response = client.post("/api/pair", headers=headers)
    assert response.status_code == 200
    code = response.json()["code"]
    assert code.isdigit() and len(code) == 6
    assert response.json()["expires_in_seconds"] == 600
    main.pairings[code]["expires_at"] = datetime.now(timezone.utc) - timedelta(seconds=1)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(f"/ws/phone?code={code}"):
            pass


def test_phone_code_is_single_use_and_forwards_haptics(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)  # one shared event loop: phone and laptop sockets talk to each other in-process
    with client:
        headers = register(client)
        code = client.post("/api/pair", headers=headers).json()["code"]
        token = headers["Authorization"].removeprefix("Bearer ")
        with client.websocket_connect(f"/ws/phone?code={code}") as phone:
            assert phone.receive_json()["type"] == "paired"
            assert phone.receive_json() == {"type": "patterns", "patterns": {"lessonNav": [80], "codeEditor": [400], "runButton": [80], "error": [70, 70, 70], "errorSection": [70, 70, 70], "lessonComplete": [70, 70, 70, 70, 70]}}
            with client.websocket_connect(f"/ws/laptop?token={token}") as laptop:
                assert laptop.receive_json()["type"] == "connected"
                patterns = {"lessonNav": [90], "codeEditor": [450], "runButton": [90], "error": [60, 100, 60], "errorSection": [60, 100, 60], "lessonComplete": [60, 100, 60, 100, 60]}
                laptop.send_json({"type": "patterns", "patterns": patterns})
                assert phone.receive_json() == {"type": "patterns", "patterns": patterns}
                laptop.send_json({"type": "haptic", "name": "pulse"})
                assert phone.receive_json() == {"type": "haptic", "name": "pulse"}
                assert laptop.receive_json() == {"type": "sent", "name": "pulse"}
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(f"/ws/phone?code={code}"):
                pass


class ToolSession(FakeLiveSession):
    def __init__(self):
        super().__init__()
        self.tool_responses = []

    async def send_realtime_input(self, **kwargs):
        self.audio.append(kwargs["audio"])
        calls = [
            SimpleNamespace(id="c1", name="open_page", args={"page": "workspace"}),
            SimpleNamespace(id="c2", name="open_page", args={"page": "admin"}),
            SimpleNamespace(id="c3", name="get_progress", args={}),
        ]
        await self.responses.put(SimpleNamespace(server_content=None, session_resumption_update=None, go_away=None, tool_call=SimpleNamespace(function_calls=calls)))

    async def send_tool_response(self, function_responses):
        self.tool_responses.extend(function_responses)


def test_live_tool_calls_run_allowlisted_actions_and_report_real_results(tmp_path, monkeypatch):
    client = client_for(tmp_path, monkeypatch)
    headers = register(client)
    assert client.post("/api/lessons/python-variables/complete", headers=headers).status_code == 200
    fake_gemini = FakeGeminiClient()
    fake_gemini.session = ToolSession()
    monkeypatch.setattr(main, "gemini_key", lambda: "test-gemini-key")
    monkeypatch.setattr(main, "gemini_live_client", lambda: fake_gemini)
    token = headers["Authorization"].removeprefix("Bearer ")
    main.gemini_resume_handles.clear()
    with client.websocket_connect(f"/ws/gemini/live?token={token}") as websocket:
        websocket.send_json({"type": "context", "voice": "Kore", "history": []})
        assert websocket.receive_json()["type"] == "connected"
        websocket.send_json({"type": "audio", "data": base64.b64encode(b"\x01\x00\x02\x00").decode("ascii")})
        action = websocket.receive_json()
        assert action == {"type": "action", "id": "c1", "name": "open_page", "args": {"page": "workspace"}}
        websocket.send_json({"type": "action_result", "id": "c1", "ok": True, "message": "The code editor page is now open."})
        for _ in range(60):
            if len(fake_gemini.session.tool_responses) == 3:
                break
            time.sleep(0.05)
        websocket.send_json({"type": "stop"})
    by_id = {item.id: item.response for item in fake_gemini.session.tool_responses}
    assert by_id["c1"] == {"ok": True, "result": "The code editor page is now open."}
    assert by_id["c2"]["ok"] is False  # invalid page is never forwarded to the website
    assert by_id["c3"]["ok"] is True and "1 of" in by_id["c3"]["result"] and "Variables and data types" in by_id["c3"]["result"]
    declared = {item["name"] for item in fake_gemini.config["tools"][0]["function_declarations"]}
    assert {"open_page", "open_lesson", "go_back", "next_lesson", "get_progress", "read_code", "run_code"} <= declared
    main.types.LiveConnectConfig.model_validate(fake_gemini.config)
