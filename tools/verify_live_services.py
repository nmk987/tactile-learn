"""Verify the REAL external services with your own keys (nothing here is mocked).

Run from the project folder after filling in .env:
    .venv\\Scripts\\python.exe tools\\verify_live_services.py        (Windows)
    python tools/verify_live_services.py                             (macOS/Linux)

Checks: Gemini Live (connect with the app's exact config incl. tools, three consecutive spoken answers on ONE session, and a real tool call),
Grok (the model in GROK_MODEL exists for your key, and a real code review of a buggy program), Groq (text tutor), and the code sandbox mode.
A check with no key is reported as SKIPPED, never as passed. Exit code is 1 if any check that ran failed.
"""
import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app import grok, main  # noqa: E402  (loads .env)
from app.runner import run_python, sandbox_status  # noqa: E402

results = []
main.SQLModel.metadata.create_all(main.engine)  # the tutor config reads the curriculum, so the tables must exist even before the server was ever started


def report(name, status, detail=""):
    results.append((name, status))
    print(f"[{status}] {name}" + (f" - {detail}" if detail else ""), flush=True)


async def run_turn(session, text, types):
    """Send one text turn and read the model's whole answer. session.receive() ends at the end of EVERY model turn."""
    audio_bytes, transcript, tool_calls = 0, [], []
    await session.send_realtime_input(text=text)
    async for response in session.receive():
        if getattr(response, "tool_call", None):
            for call in response.tool_call.function_calls:
                tool_calls.append((call.name, dict(call.args or {})))
                await session.send_tool_response(function_responses=[types.FunctionResponse(id=call.id, name=call.name, response={"ok": True, "result": "The course list page is now open."})])
        content = getattr(response, "server_content", None)
        if content:
            if content.model_turn:
                for part in content.model_turn.parts or []:
                    if part.inline_data and part.inline_data.data:
                        audio_bytes += len(part.inline_data.data)
            if getattr(content, "output_transcription", None) and content.output_transcription.text:
                transcript.append(content.output_transcription.text)
    return audio_bytes, " ".join(transcript), tool_calls


async def check_gemini():
    if not main.gemini_key():
        return report("Gemini Live", "SKIPPED", "GEMINI_API_KEY is empty")
    from google.genai import types
    client = main.gemini_live_client()
    config = main.gemini_live_config([], "Kore", None, None, "", "en-IN")
    try:
        async with client.aio.live.connect(model=main.GEMINI_LIVE_MODEL, config=config) as session:
            report("Gemini Live connect with the app's real config (tools + system instruction)", "PASSED", main.GEMINI_LIVE_MODEL)
            audio1, said1, calls1 = await asyncio.wait_for(run_turn(session, "Please open my courses page.", types), 60)
            audio2, said2, calls2 = await asyncio.wait_for(run_turn(session, "Thank you. In one short sentence, what is a Python variable?", types), 60)
            audio3, said3, _ = await asyncio.wait_for(run_turn(session, "Great. Now say goodbye in five words or fewer.", types), 60)
    except Exception as exc:  # report the real error text
        return report("Gemini Live conversation", "FAILED", f"{type(exc).__name__}: {str(exc)[:300]}")
    wanted = any(name == "open_page" and args.get("page") == "courses" for name, args in calls1 + calls2)
    report("Gemini Live spoke audio back (turn 1)", "PASSED" if audio1 > 0 else "FAILED", f"{audio1} bytes; said: {said1[:120]!r}")
    report("Gemini Live called the allowlisted open_page action", "PASSED" if wanted else "FAILED", f"tool calls seen: {calls1 + calls2}")
    report("Gemini Live answered a SECOND turn on the same session", "PASSED" if audio2 > 0 else "FAILED", f"{audio2} bytes; said: {said2[:120]!r}")
    report("Gemini Live answered a THIRD turn on the same session", "PASSED" if audio3 > 0 else "FAILED", f"{audio3} bytes; said: {said3[:120]!r}")


async def check_grok():
    if not grok.grok_configured():
        return report("Grok", "SKIPPED", "GROK_API_KEY is empty")
    try:
        models = await grok.list_models()
    except grok.GrokError as exc:
        return report("Grok model list", "FAILED", exc.message)
    model = grok.grok_model()
    report(f"Grok model '{model}' exists for this key", "PASSED" if model in models else "FAILED", "" if model in models else f"Set GROK_MODEL to one of: {', '.join(models[:12])}")
    code = "numbers = [1, 2, 3]\ntotal = 0\nfor n in numbers\n    total = total + n\nprint(total)\n"
    run = run_python(code)
    try:
        review = await grok.review_code(code, run, "Why does my program fail?")
    except grok.GrokError as exc:
        return report("Grok code review", "FAILED", exc.message)
    mentions = "colon" in review.lower() or "syntax" in review.lower()
    report("Grok reviewed a buggy program using its real run output", "PASSED" if review and mentions else "FAILED", review[:200].replace("\n", " "))


def check_groq():
    if not main.groq_key() or main.groq_key() == "your_groq_api_key_here":
        return report("Groq text tutor", "SKIPPED", "GROQ_API_KEY is empty")
    try:
        answer = main.groq_client().chat.completions.create(model=main.GROQ_MODEL, messages=[{"role": "user", "content": "In one sentence, what is a Python variable?"}], max_tokens=1024)
        text = (answer.choices[0].message.content or "").strip()
        report(f"Groq text tutor ({main.GROQ_MODEL})", "PASSED" if text else "FAILED", text[:120])
    except Exception as exc:
        report("Groq text tutor", "FAILED", f"{type(exc).__name__}: {str(exc)[:200]}")


def check_sandbox():
    status = sandbox_status()
    result = run_python("print(6 * 7)")
    ok = result["stdout"].strip() == "42"
    report(f"Code sandbox mode: {status['mode']}", "PASSED" if ok else "FAILED", status["message"] + ("" if status["isolated"] else "  (NOT safe for untrusted students)"))


async def main_async():
    check_sandbox()
    check_groq()
    await check_gemini()
    await check_grok()


asyncio.run(main_async())
failed = [name for name, status in results if status == "FAILED"]
print(f"\n{sum(s == 'PASSED' for _, s in results)} passed, {len(failed)} failed, {sum(s == 'SKIPPED' for _, s in results)} skipped")
sys.exit(1 if failed else 0)
