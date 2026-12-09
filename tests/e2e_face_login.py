"""Real-browser test of hands-free face sign-in: real Chromium, the real bundled recognition models, a fake camera fed with real faces,
a fake microphone/speech recogniser (scripted answers) and the real backend (tests/e2e_fake_gemini_server.py). The test NEVER presses a key,
clicks or taps to sign in (the only click is the sign-out button in the last scenario).
Make the camera videos:  python tests/make_face_fixtures.py <folder with sample1..6.jpg> /tmp/faces   (see that file)
Run:  JWT_SECRET=x DATABASE_URL=sqlite:////tmp/e2e_face.db python tests/e2e_fake_gemini_server.py 8766 &   then   python tests/e2e_face_login.py"""
import json
import os

from playwright.sync_api import sync_playwright

from e2e_common import BASE, check, finish

FIX = os.environ.get("FACE_FIXTURES", "/tmp/faces")

# Speech out: remember every sentence and "finish" it at once. Speech in: a fake recogniser that answers from window.__heard (a queue); an empty queue = silence.
INIT = """
window.__spoken = []; window.__streams = []; window.__heard = [];
speechSynthesis.speak = u => { window.__spoken.push(u.text); setTimeout(() => u.onend && u.onend({}), 20); };
speechSynthesis.cancel = () => {};
class FakeRecognition { start() { setTimeout(() => { const next = window.__heard.shift(); if (next !== undefined) this.onresult && this.onresult({ results: [[{ transcript: next }]] }); setTimeout(() => this.onend && this.onend(), 20); }, 60); } stop() {} abort() {} }
window.SpeechRecognition = FakeRecognition; window.webkitSpeechRecognition = FakeRecognition;
(() => { const md = navigator.mediaDevices; const orig = md.getUserMedia.bind(md);
  md.getUserMedia = async c => { if (window.__denyCamera && c && c.video) { const e = new Error('denied'); e.name = 'NotAllowedError'; throw e; }
    const s = await orig(c); if (c && c.video) window.__streams.push(s); return s; }; })();
"""
DENY = "window.__denyCamera = true;"


def launch(p, video):
    return p.chromium.launch(args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-video-capture={FIX}/{video}.mjpeg"])


def open_page(browser, heard=(), extra="", signed_out=False):
    ctx = browser.new_context(viewport={"width": 900, "height": 900}, permissions=["camera", "microphone"], base_url=BASE)
    ctx.add_init_script(INIT + f"window.__heard = {json.dumps(list(heard))};" + extra)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(BASE)
    if signed_out:
        page.evaluate("sessionStorage.setItem('face_signed_out','1')"); page.reload()
    page.errors = errors
    return ctx, page


def spoken(page): return page.evaluate("window.__spoken")
def said(page, text): return any(text in line for line in spoken(page))
def wait_said(page, text, timeout=60000):
    try:
        page.wait_for_function("t => window.__spoken.some(s => s.includes(t))", arg=text, timeout=timeout); return True
    except Exception:
        return False
def app_visible(page): return page.evaluate("!document.querySelector('#application').hidden")
def wait_app(page, timeout=60000):
    try:
        page.wait_for_selector("#application:not([hidden])", timeout=timeout); return True
    except Exception:
        return False
def me(page): return page.evaluate("fetch('/api/me', {headers:{Authorization:'Bearer '+sessionStorage.getItem('access_token')}}).then(r => r.json())")
def camera_released(page): return page.evaluate("window.__streams.length > 0 && window.__streams.every(s => s.getTracks().every(t => t.readyState === 'ended'))")


with sync_playwright() as p:
    # 1. a brand-new person: not recognised -> asked yes/no by voice -> says yes -> says a name -> confirms -> signed in, all without touching anything
    browser = launch(p, "personA")
    ctx, page = open_page(browser, heard=["yes", "my name is ana", "yes"])
    check("sign-in page: face panel is there and the e-mail form is tucked away", page.is_visible("#face-login-status") and not page.is_visible("#auth-email"))
    check("it welcomes and explains by voice", wait_said(page, "Face sign-in. Please look at the camera"))
    check("an unknown face is told it is not recognised and asked 'would you like me to create a new account? yes or no'", wait_said(page, "Would you like me to create a new account"))
    check("it asks for a name by voice", wait_said(page, "What is your first name"))
    check("it checks the name back", wait_said(page, "I heard Ana"))
    check("a new account is created and the app opens with no key, click or tap", wait_app(page))
    check("it tells the new person how it works next time", said(page, "Your account is ready, Ana. Next time, just look at the camera."))
    a_email = me(page)["email"]
    check("the account is a face account", a_email.endswith("@face.codelearn.invalid"), a_email)
    check("the camera is switched off after sign-in", camera_released(page))
    check("sign-in page error free", not page.errors, str(page.errors))
    ctx.close()

    # 2. the same person comes back: recognised straight away, no questions
    ctx, page = open_page(browser)
    check("a registered person is recognised and welcomed by name", wait_said(page, "Welcome back, Ana. Signing you in."))
    check("and the app opens", wait_app(page))
    check("it is the same account", me(page)["email"] == a_email)
    check("no registration prompt was spoken", not said(page, "I do not recognise you yet"))
    ctx.close(); browser.close()

    # 3. a different person must not get Ana's account; can register their own
    browser = launch(p, "personB")
    ctx, page = open_page(browser, heard=["no"])
    check("a stranger is not recognised and is asked yes or no", wait_said(page, "Would you like me to create a new account"))
    check("saying 'no' creates nothing and keeps looking", wait_said(page, "I will not create an account") and not app_visible(page))
    page.evaluate("window.__heard.push('yes please', 'ben', 'yes')")
    check("later the stranger registers their own account", wait_app(page) and said(page, "I heard Ben"))
    b_email = me(page)["email"]
    check("it is a different account from Ana's", b_email != a_email and b_email.endswith("@face.codelearn.invalid"))
    ctx.close(); browser.close()

    # 4. a third person: silence from the microphone never creates an account
    browser = launch(p, "personC")
    ctx, page = open_page(browser, heard=[])
    check("silence: asked again to say yes or no", wait_said(page, "Say yes to create a new account, or no if you do not want one"))
    check("silence: told that no account was created", wait_said(page, "I have not created an account"))
    page.wait_for_timeout(1500)
    check("silence never registers anybody", not app_visible(page) and not said(page, "Your account is ready"))
    ctx.close(); browser.close()

    # 4b. a clear "no, don't" is a no even when the recogniser also guesses "yes"
    browser = launch(p, "personC")
    ctx, page = open_page(browser, heard=["no don't | yes"])
    check("'no, do not' (with a stray 'yes' guess) is treated as no", wait_said(page, "I will not create an account") and not app_visible(page))
    ctx.close(); browser.close()

    # 5. two people in the picture: asked to be alone
    browser = launch(p, "group")
    ctx, page = open_page(browser)
    check("more than one person: asked to be alone in front of the camera", wait_said(page, "more than one person"))
    check("and nobody is signed in", not app_visible(page))
    ctx.close(); browser.close()

    # 6. nobody in the picture: told, and the e-mail fallback still works for a teacher or helper
    browser = launch(p, "noface")
    ctx, page = open_page(browser)
    check("no face: told it cannot see you", wait_said(page, "I cannot see you yet"))
    page.evaluate("""fetch('/api/register', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email:'teacher-fallback@example.com', password:'safe-password-123'})})""")
    page.click("#auth-other > summary")
    page.fill("#auth-email", "teacher-fallback@example.com"); page.fill("#auth-password", "safe-password-123"); page.click("#auth-submit")
    check("e-mail and password sign-in still works as a fallback", wait_app(page, 15000))
    ctx.close(); browser.close()

    # 7. camera blocked: explained, fallback opened for a helper
    browser = launch(p, "personA")
    ctx, page = open_page(browser, extra=DENY)
    check("camera blocked: it explains what to do", wait_said(page, "The camera is blocked for this page"))
    check("camera blocked: the other sign-in options are opened", page.evaluate("document.querySelector('#auth-other').open"))
    ctx.close()

    # 8. after a deliberate sign-out the same person is not signed straight back in
    ctx, page = open_page(browser, signed_out=True)
    check("after sign-out it says it will wait", wait_said(page, "You have signed out. Face sign-in will start again in a few seconds."))
    page.wait_for_timeout(2500)
    check("and the camera stays off during the pause", page.evaluate("window.__streams.length") == 0 and not app_visible(page))
    page.screenshot(path=os.environ.get("FACE_SHOT", "/tmp/face_login.png"))
    ctx.close(); browser.close()

finish()
