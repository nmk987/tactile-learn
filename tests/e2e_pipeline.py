"""Real browser + real client (gemini-live.js) + real backend, with the model replaced by tests/e2e_fake_gemini_server.py.
Proves: push-to-talk reaches the backend, the tutor answers turn after turn, the 'Thinking' state always clears, a stalled or
closed stream recovers, typed and spoken questions share ONE tutor, and tool calls really change pages.
Run:  python tests/e2e_fake_gemini_server.py 8766 &   then   python tests/e2e_pipeline.py     (needs Playwright, Chromium and Monaco, see e2e_browser.py)"""
import json

from playwright.sync_api import sync_playwright

from e2e_common import BASE, check, finish, new_context, api_login, unique

FLAGS = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]


def status(page): return page.inner_text("#connection-status")
def answer(page): return page.inner_text("#tutor-answer")
def view(page): return page.evaluate("(document.querySelector('[data-view]:not([hidden])')||{}).dataset.view")


def wait_text(page, selector, needle, timeout=8000):
    try:
        page.wait_for_function("([s, n]) => (document.querySelector(s)?.innerText || '').includes(n)", arg=[selector, needle], timeout=timeout)
        return True
    except Exception:
        return False


def ask(page, text):
    # The ask box only exists on some pages; drive it programmatically so every page can be tested.
    page.evaluate("([t]) => { document.querySelector('#tutor-question').value = t; document.querySelector('#ask-tutor').click(); }", [text])


def do(page, tool, args=None):
    ask(page, f"do:{tool}:{json.dumps(args or {})}")


with sync_playwright() as p:
    browser = p.chromium.launch(args=FLAGS)
    ctx = new_context(browser)
    page = ctx.new_page()
    errors, ask_requests = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", lambda r: ask_requests.append(r.url) if r.url.endswith("/api/ask") else None)
    api_login(page, unique("pipe"))
    page.evaluate("localStorage.setItem('tutor_timeout_ms', '2500')")
    page.reload(); page.wait_for_selector("#application:not([hidden])")

    # ---- start the tutor with Space; the greeting comes from the (fake) model through the real websocket
    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.keyboard.press("Space")
    check("tap Space starts the real tutor and it greets the student", wait_text(page, "#tutor-answer", "Hello! What do you want to learn today?", 10000), answer(page))
    check("status shows the tutor is ready for push-to-talk", wait_text(page, "#connection-status", "Ready", 5000), status(page))

    # ---- push-to-talk: speak, release, the tutor answers AND navigates; the first turn is the one that used to kill the session
    page.keyboard.down("Space"); page.wait_for_timeout(900); page.keyboard.up("Space")
    check("PTT turn 1: the tutor navigated to the course list (real tool call through the real websocket)", wait_text(page, "#tutor-answer", "Done, that worked.", 10000) and view(page) == "courses", (view(page), answer(page)))
    check("the thinking state cleared after the answer", wait_text(page, "#connection-status", "Ready", 6000), status(page))
    page.keyboard.down("Space"); page.wait_for_timeout(900); page.keyboard.up("Space")
    check("PTT turn 2 is answered on the same session (the old bug: it never was)", wait_text(page, "#tutor-answer", "Answer number 2.", 10000), answer(page))
    page.keyboard.down("Space"); page.wait_for_timeout(900); page.keyboard.up("Space")
    check("PTT turn 3 is answered too", wait_text(page, "#tutor-answer", "Answer number 3.", 10000), answer(page))
    check("status is not stuck on Thinking", wait_text(page, "#connection-status", "Ready", 6000), status(page))

    # ---- one tutor: typed questions use the same live conversation, never the separate /api/ask path
    ask(page, "What is a loop?")
    check("a typed question is answered by the same tutor", wait_text(page, "#tutor-answer", "You asked: What is a loop?"), answer(page))
    check("no separate /api/ask request was made", ask_requests == [], ask_requests)

    # ---- navigation matrix (every move is a real tool call; the page must really change)
    cases = [("open_page", {"page": "dashboard"}, "dashboard"), ("open_page", {"page": "courses"}, "courses"), ("open_page", {"page": "workspace"}, "workspace"),
             ("open_page", {"page": "settings"}, "settings"), ("open_page", {"page": "dashboard"}, "dashboard"),
             ("open_lesson", {"lesson_id": "python-variables"}, "lesson"), ("open_page", {"page": "courses"}, "courses"),
             ("open_chapter", {"chapter_id": "python-data-structures"}, "course")]
    for tool, args, expected in cases:
        do(page, tool, args)
        ok = wait_text(page, "#tutor-answer", "Done, that worked.") and view(page) == expected
        check(f"navigation: {tool} {args or ''} -> {expected}", ok, (view(page), answer(page)[:80]))
        page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "open_lesson", {"lesson_id": "python-variables"}); wait_text(page, "#tutor-answer", "Done, that worked."); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "next_lesson"); ok = wait_text(page, "#tutor-answer", "Done, that worked.")
    check("next_lesson opens the following lesson", ok and "Conditions" in page.inner_text('[data-view="lesson"]'), page.inner_text("#tutor-answer")[:80]); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "previous_lesson"); ok = wait_text(page, "#tutor-answer", "Done, that worked.")
    check("previous_lesson returns to the earlier lesson", ok and "Variables" in page.inner_text('[data-view="lesson"]')); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "previous_lesson"); ok = wait_text(page, "#tutor-answer", "first lesson")
    check("failed navigation is announced truthfully, not as success", ok and "Done, that worked" not in answer(page), answer(page)); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "next_chapter"); ok = wait_text(page, "#tutor-answer", "Done, that worked.")
    check("next_chapter opens the first lesson of the next chapter", ok and view(page) == "lesson" and "Lists" in page.inner_text('[data-view="lesson"]'), page.inner_text("#tutor-answer")[:80]); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "previous_chapter"); check("previous_chapter goes back a chapter", wait_text(page, "#tutor-answer", "Done, that worked.") and "Variables" in page.inner_text('[data-view="lesson"]')); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "open_page", {"page": "dashboard"}); wait_text(page, "#tutor-answer", "Done"); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "go_back"); ok = wait_text(page, "#tutor-answer", "Done, that worked.")
    check("go_back returns to the previous page", ok and view(page) == "lesson", (view(page), answer(page)[:60])); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    for _ in range(3):
        do(page, "open_page", {"page": "dashboard"}); wait_text(page, "#tutor-answer", "Done, that worked."); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    check("repeated commands keep working", view(page) == "dashboard")
    do(page, "get_page_info"); ok = wait_text(page, "#tutor-answer", "Done, that worked.")
    check("'where am I' is answered by a real page-info action", ok); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "open_page", {"page": "admin"}); ok = wait_text(page, "#tutor-answer", "That page does not exist")
    check("an invalid destination is refused and the tutor says so", ok and view(page) == "dashboard", (view(page), answer(page))); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "delete_everything"); check("an action outside the allowlist is refused", wait_text(page, "#tutor-answer", "not allowed"), answer(page)); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "open_lesson", {"lesson_id": "no-such-lesson"}); check("an unknown lesson is refused", wait_text(page, "#tutor-answer", "not in the curriculum"), answer(page)); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    do(page, "open_exercise", {"exercise_id": 424242}); check("an unknown exercise is refused", wait_text(page, "#tutor-answer", "does not exist"), answer(page)); page.evaluate("document.querySelector('#tutor-answer').textContent = ''")

    # ---- recovery: a silent tutor, then a closed stream
    ask(page, "stall")
    check("a stalled tutor is reported instead of 'Thinking' forever", wait_text(page, "#tutor-answer", "did not answer in time", 8000), answer(page))
    check("the state resets after the failure", wait_text(page, "#connection-status", "Ready", 6000), status(page))
    ask(page, "Are you back?")
    check("the tutor works again after a stall", wait_text(page, "#tutor-answer", "You asked: Are you back?", 8000), answer(page))
    ask(page, "close")
    page.wait_for_timeout(3500)
    ask(page, "After reconnect")
    check("the session recovers after Gemini closes the stream", wait_text(page, "#tutor-answer", "You asked: After reconnect", 12000), (status(page), answer(page)))
    check("no uncaught page errors", not errors, errors[:3])
    browser.close()

finish()
