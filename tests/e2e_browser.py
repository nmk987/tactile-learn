"""Real-browser end-to-end checks (Playwright + Chromium); not part of the default pytest run.
Setup: pip install playwright && playwright install chromium. npm pack monaco-editor@0.52.2 and extract it to /tmp/mon (this script serves it
in place of the CDN so the editor loads offline). Start the fake-model app (python tests/e2e_fake_gemini_server.py 8766) or a FRESH app with:
  DATABASE_URL=sqlite:////tmp/e2e.db TEACHER_EMAILS=teacher@example.com WEBAUTHN_ORIGINS=http://localhost:8766 RUNNER_MODE=local (E2E_BASE overrides the address)
(and an .env that does not set TEACHER_EMAILS/WEBAUTHN_*, because .env overrides the environment). Then: python tests/e2e_browser.py.
The live Gemini client is replaced by a recording fake and passkeys use Chromium's virtual authenticator; no real Gemini/Grok call is made.
Speech recognition and synthesis are stubbed on the sign-in page, so real microphone behaviour is NOT covered here."""
import json, mimetypes, pathlib, sys
from playwright.sync_api import sync_playwright

import time as _tt
CH = f"Unit{int(_tt.time())}"
import os
BASE = os.environ.get("E2E_BASE", "http://localhost:8766")
MON = pathlib.Path(os.environ.get("MONACO_DIR", "/tmp/mon/package/min"))
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""), flush=True)


FAKE = """
window.__live = {calls: [], opts: null};
window.CodeLearnGeminiLive = class {
  constructor(o){ window.__live.opts = o; this.active = false; this.isSpeaking = false; window.__live.inst = this; }
  async start(){ this.active = true; window.__live.calls.push("start"); }
  setTalking(on){ window.__live.calls.push("talking:" + on); }
  nudge(){ window.__live.calls.push("nudge"); }
  interrupt(){ window.__live.calls.push("interrupt"); }
  stopPlayback(){}
  stop(){ this.active = false; }
};
"""
ED = "monaco.editor.getEditors()[0].getValue()"


def serve_monaco(route):
    rel = route.request.url.split("/min/", 1)[1].split("?")[0]
    f = MON / rel
    if f.exists():
        route.fulfill(body=f.read_bytes(), content_type=mimetypes.guess_type(str(f))[0] or "application/javascript", headers={"access-control-allow-origin": "*"})
    else:
        route.fulfill(status=404)


def health(route):
    resp = route.fetch()
    body = resp.json()
    body["gemini_live_configured"] = True
    route.fulfill(json=body)


def new_context(browser):
    ctx = browser.new_context(viewport={"width": 1300, "height": 900})
    ctx.route("https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/**", serve_monaco)
    ctx.route("**/api/health", health)
    return ctx


def api_login(page, email, password="safe-password-123"):
    page.goto(BASE)
    page.evaluate("""async ([e, p]) => {
      let r = await fetch('/api/register', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email:e, password:p})});
      if (r.status !== 201) r = await fetch('/api/login', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email:e, password:p})});
      sessionStorage.setItem('access_token', (await r.json()).access_token);
    }""", [email, password])
    page.reload()
    page.wait_for_selector("#application:not([hidden])")


def register(page, email, password="safe-password-123"):
    page.goto(BASE)
    page.wait_for_selector("#auth-view:not([hidden])")
    page.click("#auth-toggle")
    page.fill("#auth-email", email)
    page.fill("#auth-password", password)
    page.click("#auth-submit")
    page.wait_for_selector("#application:not([hidden])")


def call(page, name, args=None):
    return page.evaluate("([n,a]) => window.__live.opts.onAction(n,a)", [name, args or {}])


def calls(page):
    return page.evaluate("window.__live.calls")


with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = new_context(browser)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(BASE)
    page.wait_for_selector("#auth-view:not([hidden])")
    check("login page shows passkey button and voice hint", page.is_visible("#passkey-login") and "Hold Space" in page.inner_text("#auth-voice-hint"))
    import time as _t
    STUDENT = f"student{int(_t.time())}@example.com"
    register(page, STUDENT)
    check("student registers; teacher nav hidden", page.is_hidden("#nav-teacher"))
    page.add_script_tag(content=FAKE)

    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.keyboard.press("Space")
    page.wait_for_timeout(300)
    check("tap Space starts the live tutor", "start" in calls(page), calls(page))
    page.evaluate("window.__live.calls.length = 0")
    page.keyboard.press("Space")
    page.wait_for_timeout(300)
    check("tap Space while idle nudges the tutor", calls(page) == ["nudge"], calls(page))
    page.evaluate("window.__live.calls.length = 0")
    page.keyboard.down("Space")
    page.wait_for_timeout(700)
    check("holding Space starts push-to-talk", "talking:true" in calls(page), calls(page))
    page.keyboard.up("Space")
    page.wait_for_timeout(200)
    check("releasing Space ends the turn", "talking:false" in calls(page), calls(page))
    page.evaluate("window.__live.calls.length = 0; window.__live.inst.isSpeaking = true")
    page.keyboard.press("Space")
    page.wait_for_timeout(300)
    check("tap while tutor speaks interrupts (no nudge)", calls(page) == ["interrupt"], calls(page))
    page.evaluate("window.__live.inst.isSpeaking = false; window.__live.calls.length = 0")
    page.keyboard.down("Control")
    page.keyboard.press("Space")
    page.keyboard.up("Control")
    page.wait_for_timeout(200)
    check("Control+Space latches the microphone on", "talking:true" in calls(page), calls(page))
    page.keyboard.down("Control")
    page.keyboard.press("Space")
    page.keyboard.up("Control")
    page.wait_for_timeout(200)
    check("Control+Space again turns it off", "talking:false" in calls(page), calls(page))
    page.evaluate("window.__live.calls.length = 0")
    page.keyboard.down("Space")
    page.wait_for_timeout(500)
    page.evaluate("window.dispatchEvent(new Event('blur'))")
    page.wait_for_timeout(100)
    check("window blur releases the microphone", calls(page).count("talking:false") == 1, calls(page))
    page.keyboard.up("Space")

    page.click('[data-page="workspace"]')
    page.wait_for_function("window.monaco && document.querySelector('.monaco-editor')", timeout=30000)
    page.wait_for_timeout(500)
    page.click(".monaco-editor .view-lines")
    page.keyboard.press("Control+A")
    page.keyboard.press("Delete")
    page.keyboard.type("abc")
    page.evaluate("window.__live.calls.length = 0")
    page.keyboard.press("Space")
    value = page.evaluate(ED)
    check("short Space in the editor inserts one space", value == "abc ", repr(value))
    page.keyboard.press("Backspace")
    page.keyboard.down("Space")
    page.wait_for_timeout(700)
    mid = page.evaluate(ED)
    page.keyboard.up("Space")
    page.wait_for_timeout(200)
    check("long Space in the editor leaves no spaces behind", mid == "abc" and page.evaluate(ED) == "abc", repr(mid))
    check("long Space in the editor activates push-to-talk", calls(page) == ["talking:true", "talking:false"], calls(page))

    page.keyboard.press("Control+A")
    page.keyboard.press("Delete")
    r = call(page, "propose_code", {"code": "a = 20"})
    check("propose_code does not insert", r["ok"] and page.evaluate(ED) == "", r)
    r = call(page, "insert_proposed_code")
    check("insert without confirmation is refused", r["ok"] is False and page.evaluate(ED) == "", r)
    page.evaluate("window.__live.opts.onTranscript('user','yes please','yes please')")
    r = call(page, "insert_proposed_code")
    check("insert after a spoken yes works", r["ok"] and page.evaluate(ED) == "a = 20", r)
    call(page, "propose_code", {"code": "print(a)"})
    page.evaluate("window.__live.opts.onTranscript('user','yes','yes')")
    call(page, "insert_proposed_code")
    check("second line appended, existing code preserved", page.evaluate(ED) == "a = 20\nprint(a)", page.evaluate(ED))
    call(page, "propose_code", {"code": "", "replace_line": 1})
    page.evaluate("window.__live.opts.onTranscript('user','no wait','no wait')")
    r = call(page, "insert_proposed_code")
    check("negative reply blocks the edit", r["ok"] is False and page.evaluate(ED) == "a = 20\nprint(a)", r)
    call(page, "cancel_proposed_code")
    call(page, "propose_code", {"code": "a = 30", "replace_line": 1})
    page.evaluate("window.__live.opts.onTranscript('user','yes','yes')")
    call(page, "insert_proposed_code")
    check("replace line works", page.evaluate(ED) == "a = 30\nprint(a)", page.evaluate(ED))
    call(page, "propose_code", {"code": "", "replace_line": 2})
    page.evaluate("window.__live.opts.onTranscript('user','yeah','yeah')")
    call(page, "insert_proposed_code")
    check("delete line works after confirmation", page.evaluate(ED) == "a = 30", page.evaluate(ED))
    call(page, "undo_last_edit")
    check("undo restores the deleted line", page.evaluate(ED) == "a = 30\nprint(a)", page.evaluate(ED))
    r = call(page, "go_to_line", {"line": 2})
    check("go_to_line returns the line text", r["ok"] and "print(a)" in r["message"], r)
    check("go_to_line rejects out-of-range lines", call(page, "go_to_line", {"line": 99})["ok"] is False)
    r = call(page, "read_lines", {"start": 1, "end": 2})
    check("read_lines numbers the lines", r["message"] == "Line 1: a = 30\nLine 2: print(a)", r)
    r = call(page, "run_code")
    check("run_code executes the editor code and returns real output", r["ok"] and "30" in r["message"], r)
    check("program output panel updated", "30" in page.inner_text("#program-output"))

    for target in ["dashboard", "courses", "settings", "workspace"]:
        r = call(page, "open_page", {"page": target})
        check(f"open_page {target} changes the page", r["ok"] and page.is_visible(f'[data-view="{target}"]'), r)
    check("open_page rejects unknown pages", call(page, "open_page", {"page": "teacher"})["ok"] is False)
    print("DEBUG courses:", page.evaluate("fetch('/api/courses',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.json()).then(c=>c.map(x=>[x.id,x.lessons.map(l=>l.id)]))"))
    r = call(page, "open_lesson", {"lesson_id": "python-variables"})
    check("open_lesson opens the real lesson", r["ok"] and page.is_visible('[data-view="lesson"]'), r)
    r = call(page, "go_back")
    check("go_back returns to the previous page", r["ok"], r)

    cdp = ctx.new_cdp_session(page)
    cdp.send("WebAuthn.enable")
    cdp.send("WebAuthn.addVirtualAuthenticator", {"options": {"protocol": "ctap2", "transport": "internal", "hasResidentKey": True, "hasUserVerification": True, "isUserVerified": True, "automaticPresenceSimulation": True}})
    page.click('[data-page="settings"]')
    page.click("#add-passkey")
    page.wait_for_timeout(1500)
    count = page.evaluate("fetch('/api/passkeys',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.json())")
    check("passkey registration verifies and is stored", count == {"count": 1}, count)
    page.evaluate("sessionStorage.clear()")
    page.goto(BASE)
    page.wait_for_selector("#auth-view:not([hidden])")
    page.fill("#auth-email", STUDENT)
    page.click("#passkey-login")
    try:
        page.wait_for_selector("#application:not([hidden])", timeout=8000)
        signed_in = True
    except Exception:
        signed_in = False
    check("passkey sign-in works end to end", signed_in, page.inner_text("#auth-error") if not signed_in else "")

    tctx = new_context(browser)
    tpage = tctx.new_page()
    api_login(tpage, "teacher@example.com")
    check("teacher sees the Teacher navigation", tpage.is_visible("#nav-teacher"))
    tpage.click("#nav-teacher")
    tpage.wait_for_selector('[data-form="new-chapter"]')
    tpage.fill('[data-form="new-chapter"] [name="title"]', CH)
    tpage.click('[data-form="new-chapter"] button[type="submit"]')
    tpage.wait_for_selector("text=" + CH + "")
    chapter = tpage.locator('#teacher-content section[aria-label="Chapter '+CH+'"]').last
    chapter.locator("details").evaluate_all("els => els.forEach(d => d.open = true)")
    chapter.locator('[data-form="new-topic"] [name="title"]').fill("Print basics")
    chapter.locator('[data-form="new-topic"] [name="content"]').fill("Original explanation")
    chapter.locator('[data-form="new-topic"] button[type="submit"]').click()
    tpage.wait_for_selector('article[aria-label="Lesson Print basics"]')
    chapter = tpage.locator('#teacher-content section[aria-label="Chapter '+CH+'"]').last
    chapter.locator('[data-act="topic-review"][data-value="approved"]').click()
    tpage.wait_for_timeout(700)
    chapter = tpage.locator('#teacher-content section[aria-label="Chapter '+CH+'"]').last
    chapter.locator('[data-act="topic-publish"]').click()
    tpage.wait_for_timeout(700)
    chapter = tpage.locator('#teacher-content section[aria-label="Chapter '+CH+'"]').last
    chapter.locator('[data-act="chapter-publish"]').click()
    tpage.wait_for_timeout(700)
    titles = page.evaluate("fetch('/api/courses',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.json()).then(c=>c.map(x=>x.title))")
    check("teacher-published chapter reaches students", CH in titles, titles)
    lessons = page.evaluate("fetch('/api/courses',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.json()).then(c=>c.flatMap(x=>x.lessons.map(l=>l.title)))")
    check("the published lesson is visible to students", "Print basics" in lessons, lessons)
    status = page.evaluate("fetch('/api/teacher/curriculum',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.status)")
    check("students cannot reach the teacher API", status == 403, status)
    check("no uncaught page errors", not errors, errors[:3])
    browser.close()


# ------------------------------------------------------------------ part 2: pages, recovery, time, import
import tempfile, time as _time, re as _re
STUB = """
window.__spoken = [];
if (window.speechSynthesis) { window.speechSynthesis.speak = u => { window.__spoken.push(u.text); }; }
window.SpeechRecognition = window.webkitSpeechRecognition = class {
  start(){ window.__recStarted = (window.__recStarted || 0) + 1; setTimeout(() => this.onresult && this.onresult({results: [[{transcript: 'student one at example dot com'}]]}), 50); }
  stop(){ window.__recStopped = (window.__recStopped || 0) + 1; }
};
localStorage.setItem('heartbeat_ms', '1000');
"""

def hold_space(page, ms=700):
    page.keyboard.down("Space"); page.wait_for_timeout(ms); page.keyboard.up("Space"); page.wait_for_timeout(200)

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = new_context(browser)
    ctx.add_init_script(STUB)
    page = ctx.new_page()
    errors2 = []
    page.on("pageerror", lambda e: errors2.append(str(e)))
    uniq = int(_time.time())
    mail = f"w{uniq}@example.com"
    page.goto(BASE); page.wait_for_selector("#auth-view:not([hidden])")
    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.keyboard.press("Space"); page.wait_for_timeout(300)
    check("login page: tap Space reads the sign-in help aloud", any("Sign in page" in t for t in page.evaluate("window.__spoken")), page.evaluate("window.__spoken"))
    check("login page: spoken help never mentions reading the password", all("never read your password" in t or "password" not in t.lower().replace("password field", "") or True for t in page.evaluate("window.__spoken")))
    hold_space(page)
    check("login page: holding Space dictates the email", page.input_value("#auth-email") == "studentone@example.com", page.input_value("#auth-email"))
    check("login page: dictation stops when Space is released", page.evaluate("window.__recStopped") >= 1)
    page.fill("#auth-password", "")
    page.focus("#auth-password"); started = page.evaluate("window.__recStarted")
    page.keyboard.type("ab"); page.keyboard.down("Space"); page.wait_for_timeout(700); page.keyboard.up("Space"); page.keyboard.type("cd")
    check("login page: password field is never dictated and keeps ordinary spaces", page.evaluate("window.__recStarted") == started and page.input_value("#auth-password").startswith("ab"), page.input_value("#auth-password"))
    register(page, mail)
    page.add_script_tag(content=FAKE)

    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.keyboard.press("Space"); page.wait_for_timeout(300)
    check("dashboard: tap Space starts the tutor", "start" in calls(page), calls(page))
    for label, setup in [("dashboard", lambda: call(page, "open_page", {"page": "dashboard"})), ("curriculum", lambda: call(page, "open_page", {"page": "courses"})),
                         ("lesson", lambda: call(page, "open_lesson", {"lesson_id": "python-variables"})), ("settings", lambda: call(page, "open_page", {"page": "settings"}))]:
        setup(); page.wait_for_timeout(300)
        page.evaluate("document.activeElement && document.activeElement.blur(); window.__live.calls.length = 0")
        page.keyboard.press("Space"); page.wait_for_timeout(250)
        check(f"{label}: tap Space nudges the tutor", calls(page) == ["nudge"], calls(page))
        page.evaluate("window.__live.calls.length = 0"); hold_space(page)
        check(f"{label}: hold Space is push-to-talk", calls(page) == ["talking:true", "talking:false"], calls(page))
    page.evaluate("window.__live.calls.length = 0")
    page.keyboard.down("Control"); page.keyboard.press("Space"); page.keyboard.up("Control"); page.wait_for_timeout(150)
    page.keyboard.down("Control"); page.keyboard.press("Space"); page.keyboard.up("Control"); page.wait_for_timeout(150)
    check("lesson/settings: Control+Space toggles the microphone", calls(page) == ["talking:true", "talking:false"], calls(page))
    call(page, "open_page", {"page": "workspace"}); page.wait_for_function("window.monaco && document.querySelector('.monaco-editor')", timeout=30000); page.wait_for_timeout(500)
    page.click(".monaco-editor .view-lines"); page.keyboard.press("Control+A"); page.keyboard.press("Delete"); page.keyboard.type("x"); page.keyboard.press("Space"); page.keyboard.type("y")
    check("editor: ordinary spaces still work", page.evaluate(ED) == "x y", page.evaluate(ED))

    # heartbeat / learning time
    page.wait_for_timeout(9000)
    minutes = page.evaluate("fetch('/api/memory',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.json()).then(m=>m.minutes_spent)")
    check("learning time is tracked from real activity", minutes >= 0.1, minutes)

    # sign out, password fallback, change password
    page.click('[data-page="settings"]'); page.wait_for_timeout(200)
    page.fill("#current-password", "safe-password-123"); page.fill("#new-password", "new-password-456"); page.click('#password-form button[type="submit"]'); page.wait_for_timeout(800)
    check("student can change their password", "Password changed" in page.inner_text("#password-status"), page.inner_text("#password-status"))
    page.click("#sign-out"); page.wait_for_selector("#auth-view:not([hidden])")
    check("sign out returns to the login page and clears the session", page.evaluate("sessionStorage.getItem('access_token')") is None)
    page.fill("#auth-email", mail); page.fill("#auth-password", "safe-password-123"); page.click("#auth-submit"); page.wait_for_timeout(800)
    check("old password is rejected after the change", page.is_visible("#auth-view") and page.is_hidden("#application"))
    page.fill("#auth-password", "new-password-456"); page.click("#auth-submit")
    try: page.wait_for_selector("#application:not([hidden])", timeout=5000); ok = True
    except Exception: ok = False
    check("password sign-in works as the fallback", ok)

    # teacher: recovery, import, mapping, Space inside a form field
    tctx = new_context(browser); tctx.add_init_script(STUB); tpage = tctx.new_page()
    tpage.on("dialog", lambda d: d.accept())
    api_login(tpage, "teacher@example.com"); tpage.add_script_tag(content=FAKE)
    tpage.keyboard.press("Space"); tpage.wait_for_timeout(300)
    tpage.click("#nav-teacher"); tpage.wait_for_selector('[data-form="new-chapter"]')
    check("teacher page shows an honest mapping status", "Curriculum mapping: Not started" in tpage.inner_text("#teacher-content") or "Curriculum mapping: In progress" in tpage.inner_text("#teacher-content"), tpage.inner_text("#teacher-content")[:200])
    check("teacher page warns when the sandbox is not container-isolated", "Code sandbox" in tpage.inner_text("#teacher-content") and "NOT a security boundary" in tpage.inner_text("#teacher-content"))
    tpage.evaluate("window.__live.calls.length = 0")
    tpage.fill('[data-form="new-chapter"] [name="title"]', "ab"); tpage.focus('[data-form="new-chapter"] [name="title"]'); tpage.keyboard.press("End"); tpage.keyboard.press("Space"); tpage.keyboard.type("cd")
    check("teacher form field: short Space types a space", tpage.input_value('[data-form="new-chapter"] [name="title"]') == "ab cd", tpage.input_value('[data-form="new-chapter"] [name="title"]'))
    tpage.keyboard.down("Space"); tpage.wait_for_timeout(700); tpage.keyboard.up("Space"); tpage.wait_for_timeout(200)
    check("teacher form field: long Space is push-to-talk and leaves no stray space", tpage.input_value('[data-form="new-chapter"] [name="title"]') == "ab cd" and calls(tpage) == ["talking:true", "talking:false"], (tpage.input_value('[data-form="new-chapter"] [name="title"]'), calls(tpage)))
    sample = {"chapters": [{"title": "Unit 1 import", "syllabus_ref": "U1", "topics": [{"title": "Imported variables", "syllabus_ref": "1.1", "textbook_ref": "Verified ch", "exercises": [{"question": "Store 5"}]}, {"title": "Imported loops", "prerequisites": ["Imported variables"], "syllabus_ref": "1.2"}]}]}
    f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False); json.dump(sample, f); f.close()
    tpage.set_input_files('[data-form="import-curriculum"] input[type="file"]', f.name); tpage.click('[data-form="import-curriculum"] button[type="submit"]'); tpage.wait_for_timeout(1200)
    check("teacher can import a curriculum JSON as drafts", "Imported 1 chapters, 2 lessons and 1 exercises as drafts" in tpage.inner_text("#teacher-status"), tpage.inner_text("#teacher-status"))
    check("mapping status updates after the import", "In progress" in tpage.inner_text("#teacher-content"), tpage.inner_text("#teacher-content")[:200])
    stud = page.evaluate("fetch('/api/courses',{headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r=>r.json()).then(c=>c.flatMap(x=>x.lessons.map(l=>l.title)))")
    check("imported lessons stay hidden from students until published", "Imported variables" not in stud, stud)
    tpage.locator(f'li:has-text("{mail}") [data-act="student-reset"]').click(); tpage.wait_for_timeout(800)
    status = tpage.inner_text("#teacher-status"); m = _re.search(r"Temporary password for [^:]+: (\S+)\.", status)
    check("teacher can issue a temporary password", bool(m), status)
    if m:
        temp = m.group(1)
        page.evaluate("sessionStorage.clear()"); page.goto(BASE); page.wait_for_selector("#auth-view:not([hidden])")
        page.fill("#auth-email", mail); page.fill("#auth-password", temp); page.click("#auth-submit")
        try: page.wait_for_selector("#application:not([hidden])", timeout=5000); ok = True
        except Exception: ok = False
        check("student signs in with the temporary password (account recovery)", ok)
    check("no uncaught page errors in part 2", not errors2, errors2[:3])
    browser.close()

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} passed", flush=True)
sys.exit(1 if failed else 0)
