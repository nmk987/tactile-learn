"""Starts the REAL backend with the Gemini client replaced by a fake whose session behaves like the real google-genai
AsyncSession (receive() ends after every completed model turn). It lets a real browser exercise the real client,
websocket, tool-call and navigation path without a Gemini key. Scripted 'model' behaviour:
  * after the student finishes a push-to-talk turn (audio_stream_end) it answers with audio; the 1st such turn also asks to open the course list;
  * typed/spoken text 'do:<tool>:<json args>' makes it call that tool; 'stall' makes it stay silent; 'close' makes Gemini close the stream;
  * any other text gets a plain spoken answer. Usage: python tests/e2e_fake_gemini_server.py [port]   (env: DATABASE_URL, TEACHER_EMAILS)"""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import uvicorn  # noqa: E402
from app import main  # noqa: E402

SILENCE = (b"\x00\x01" * 1200)  # 50 ms of near-silence at 24 kHz, 16-bit


def audio_event(text):
    part = SimpleNamespace(inline_data=SimpleNamespace(data=SILENCE))
    content = SimpleNamespace(model_turn=SimpleNamespace(parts=[part]), input_transcription=None, output_transcription=SimpleNamespace(text=text), interrupted=False, turn_complete=False)
    return SimpleNamespace(server_content=content, session_resumption_update=None, go_away=None, tool_call=None)


def input_event(text):
    content = SimpleNamespace(model_turn=None, input_transcription=SimpleNamespace(text=text), output_transcription=None, interrupted=False, turn_complete=False)
    return SimpleNamespace(server_content=content, session_resumption_update=None, go_away=None, tool_call=None)


def complete_event():
    return SimpleNamespace(server_content=SimpleNamespace(model_turn=None, input_transcription=None, output_transcription=None, interrupted=False, turn_complete=True), session_resumption_update=None, go_away=None, tool_call=None)


def tool_event(call_id, name, args):
    return SimpleNamespace(server_content=None, session_resumption_update=None, go_away=None, tool_call=SimpleNamespace(function_calls=[SimpleNamespace(id=call_id, name=name, args=args)]))


class FakeSession:
    def __init__(self):
        self.responses, self.ptt_turns, self.calls = asyncio.Queue(), 0, 0
        self.pending_tool = False

    async def receive(self):
        while True:
            item = await self.responses.get()
            if item is None:
                return
            yield item
            content = getattr(item, "server_content", None)
            if content is not None and getattr(content, "turn_complete", False):
                return

    def say(self, text):
        self.responses.put_nowait(audio_event(text))
        self.responses.put_nowait(complete_event())

    async def send_realtime_input(self, **kwargs):
        if kwargs.get("audio_stream_end"):
            self.ptt_turns += 1
            self.responses.put_nowait(input_event("open my courses" if self.ptt_turns == 1 else "tell me more"))
            if self.ptt_turns == 1:
                self.calls += 1
                self.pending_tool = True
                self.responses.put_nowait(tool_event(f"c{self.calls}", "open_page", {"page": "courses"}))
            else:
                self.say(f"Answer number {self.ptt_turns}.")
        text = kwargs.get("text")
        if text:
            raw = text.split(": ", 1)[-1] if text.startswith("The student typed") else text
            if raw.startswith("do:"):
                _, name, args = raw.split(":", 2)
                self.calls += 1
                self.pending_tool = True
                self.responses.put_nowait(tool_event(f"c{self.calls}", name, json.loads(args or "{}")))
            elif raw == "stall":
                pass
            elif raw == "close":
                self.responses.put_nowait(None)
            elif raw.startswith("The session has just started") or raw.startswith("The camera") or raw.startswith("The page has just greeted"):
                if raw.startswith("The page has just greeted"):
                    pass  # the page already greeted; the tutor waits quietly
                else:
                    self.say("Hello! What do you want to learn today?")
            else:
                self.say(f"You asked: {raw[:60]}")

    async def send_tool_response(self, function_responses):
        results = [f.response for f in function_responses]
        self.pending_tool = False
        ok = all(r.get("ok") for r in results)
        self.say("Done, that worked." if ok else "Sorry, that did not work: " + "; ".join(str(r.get("result")) for r in results))

    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return False


class FakeClient:
    def __init__(self):
        self.aio = SimpleNamespace(live=SimpleNamespace(connect=lambda **kwargs: FakeSession()))

    def close(self): pass


main.gemini_key = lambda: "fake-key-for-e2e"
main.gemini_live_client = lambda: FakeClient()

if __name__ == "__main__":
    uvicorn.run(main.app, host="127.0.0.1", port=int(sys.argv[1]) if len(sys.argv) > 1 else 8766, log_level="warning")
