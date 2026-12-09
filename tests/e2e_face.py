"""Real-browser tests of the optional face-PRESENCE feature: the real bundled detector, a fake camera fed with a real face photo (or a
plain image), the real client and the fake-model backend (tests/e2e_fake_gemini_server.py). Camera video files are made like this:
  JPEG frames concatenated into a .mjpeg (640x480) -> Chromium --use-file-for-fake-video-capture. Set FACE_MJPEG / NOFACE_MJPEG.
Run: python tests/e2e_fake_gemini_server.py 8766 &   then   python tests/e2e_face.py"""
import os

from playwright.sync_api import sync_playwright

from e2e_common import BASE, check, finish, new_context, api_login, unique

FACE = os.environ.get("FACE_MJPEG", "/tmp/face_sample1.mjpeg")
NOFACE = os.environ.get("NOFACE_MJPEG", "/tmp/noface.mjpeg")
FRESH_PAGE = """(() => { let active = false; const ua = { get hasBeenActive() { return active; }, get isActive() { return active; } };
  Object.defineProperty(navigator, 'userActivation', { get: () => ua });
  addEventListener('keydown', () => { active = true; }, true); addEventListener('pointerdown', () => { active = true; }, true); })();"""
PRESET = FRESH_PAGE + "if (!sessionStorage.getItem('__preset')) { sessionStorage.setItem('__preset','1'); localStorage.setItem('face_presence','on'); localStorage.setItem('face_consent','yes'); localStorage.setItem('face_timeout_ms','%d'); }"


def flags(video):
    return ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-video-capture={video}"]


def spoken(page): return page.evaluate("window.__spoken")
def greetings(page): return [t for t in spoken(page) if "What would you like to learn today" in t]
def camera_released(page): return page.evaluate("window.__streams.length > 0 && window.__streams.every(s => s.getTracks().every(t => t.readyState === 'ended'))")
def face_status(page): return page.evaluate("[...document.querySelectorAll('[data-face-status]')].map(n => n.textContent).join(' | ')")


def wait_fn(page, expr, timeout=25000):
    try:
        page.wait_for_function(expr, timeout=timeout)
        return True
    except Exception:
        return False


def start_tutor(page):
    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.keyboard.press("Space")
    return wait_fn(page, "document.querySelector('#connection-status')?.innerText.includes('Ready')", 12000)


with sync_playwright() as p:
    # ============ A. face seen on the sign-in page, then sign in ============
    browser = p.chromium.launch(args=flags(FACE))
    ctx = new_context(browser, PRESET % 25000)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    # (The sign-in page no longer has this camera checkbox: it now has hands-free FACE SIGN-IN, tested in e2e_face_login.py.
    #  The presence greeting is still available to a signed-in student who turned it on, so it is tested from the signed-in state.)
    api_login(page, unique("facea"))
    check("signed in with the camera choice saved: a face is detected locally", wait_fn(page, "document.querySelector('[data-face-status]').textContent.includes('Press any key')"), face_status(page))
    check("no speech before the browser allows it (no key pressed yet)", spoken(page) == [], spoken(page))
    check("the camera is released as soon as the face is seen", camera_released(page))
    page.keyboard.press("Shift")
    page.wait_for_selector("#application:not([hidden])")
    check("after sign-in the tutor greets immediately with the predefined greeting", wait_fn(page, "window.__spoken.some(t => t.includes('What would you like to learn today'))", 8000), spoken(page))
    check("the greeting tells push-to-talk users how to answer", any("Hold the space bar" in t for t in greetings(page)), greetings(page))
    check("the greeting is spoken exactly once", len(greetings(page)) == 1, greetings(page))
    check("the live tutor started in the background, ready for the answer", wait_fn(page, "document.querySelector('#connection-status')?.innerText.includes('Ready')", 12000), page.inner_text("#connection-status"))
    page.wait_for_timeout(2500)
    check("the model does not greet a second time", "Hello! What do you want to learn today?" not in page.inner_text("#tutor-answer"), page.inner_text("#tutor-answer"))
    page.keyboard.down("Space"); page.wait_for_timeout(900); page.keyboard.up("Space")
    check("the student answers by voice and the same tutor responds", wait_fn(page, "document.querySelector('#tutor-answer').innerText.includes('Done, that worked.')", 10000), page.inner_text("#tutor-answer"))
    page.on("dialog", lambda d: d.accept())
    page.click('[data-page="settings"]')
    page.evaluate("document.querySelector('#face-presence').click()"); page.wait_for_timeout(500)
    page.evaluate("document.querySelector('#face-presence').click()"); page.wait_for_timeout(1500)
    check("turning the camera off and on again never greets a second time in the same session", len(greetings(page)) == 1, greetings(page))
    check("no uncaught page errors (A)", not errors, errors[:3])
    browser.close()

    # ============ B. already signed in: the face is detected when the app opens ============
    browser = p.chromium.launch(args=flags(FACE))
    ctx = new_context(browser, PRESET % 25000)
    page = ctx.new_page()
    api_login(page, unique("faceb"))
    check("app entry: face detected, tutor waits for the first key press before speaking", wait_fn(page, "document.querySelector('[data-face-status]').textContent.includes('Press any key')"), face_status(page))
    page.keyboard.press("Shift")
    check("app entry: the greeting is spoken once the browser allows it", wait_fn(page, "window.__spoken.some(t => t.includes('What would you like to learn today'))", 6000), spoken(page))
    check("app entry: the tutor session starts for the reply", wait_fn(page, "document.querySelector('#connection-status')?.innerText.includes('Ready')", 12000))
    check("app entry: camera released and greeting happened once", camera_released(page) and len(greetings(page)) == 1)
    browser.close()

    # ============ C. camera permission denied ============
    browser = p.chromium.launch(args=flags(FACE))
    ctx = new_context(browser, "window.__denyCamera = true; " + PRESET % 25000)
    page = ctx.new_page()
    api_login(page, unique("facec"))
    check("denied: the student is told the camera stays off", wait_fn(page, "document.querySelector('[data-face-status]').textContent.includes('Camera permission was denied')", 10000), face_status(page))
    check("denied: no greeting is spoken by the camera feature", greetings(page) == [])
    check("denied: the keyboard alternative works (Space starts the tutor)", start_tutor(page))
    page.evaluate("document.querySelector('#tutor-question').value = 'hello'; document.querySelector('#ask-tutor').click()")
    check("denied: the conversation works normally without the camera", wait_fn(page, "document.querySelector('#tutor-answer').innerText.includes('You asked: hello')", 8000))
    browser.close()

    # ============ D. no face in front of the camera ============
    browser = p.chromium.launch(args=flags(NOFACE))
    ctx = new_context(browser, PRESET % 4000)
    page = ctx.new_page()
    api_login(page, unique("faced"))
    check("no face: the student is told nobody was seen and how to start", wait_fn(page, "document.querySelector('[data-face-status]').textContent.includes('could not see you')", 20000), face_status(page))
    check("no face: the camera is released and nothing was spoken", camera_released(page) and greetings(page) == [])
    check("no face: Space still starts the tutor", start_tutor(page))
    browser.close()

    # ============ E. consent, pause and voice control ============
    browser = p.chromium.launch(args=flags(FACE))
    ctx = new_context(browser)
    page = ctx.new_page()
    messages = []
    def on_dialog(d):
        messages.append(d.message)
        d.dismiss() if len(messages) == 1 else d.accept()
    page.on("dialog", on_dialog)
    api_login(page, unique("facee"))
    page.click('[data-page="settings"]')
    check("the camera is off by default", not page.is_checked("#face-presence") and page.evaluate("window.__streams.length") == 0)
    page.evaluate("document.querySelector('#face-presence').click()"); page.wait_for_timeout(500)
    check("consent text explains presence-only, no recording, no identification", "notice that you are sitting at the computer" in messages[0] and "does not recognise or identify you" in messages[0] and "nothing is recorded, saved or sent" in messages[0], messages[:1])
    check("declining keeps the camera off and the box unchecked", not page.is_checked("#face-presence") and page.evaluate("window.__streams.length") == 0)
    page.evaluate("document.querySelector('#face-presence').click()")
    check("accepting turns the camera on", wait_fn(page, "window.__streams.length > 0", 8000))
    page.evaluate("document.querySelector('#face-presence').click()"); page.wait_for_timeout(800)
    check("unchecking pauses detection and releases the camera", camera_released(page) and "off" in face_status(page).lower(), face_status(page))
    check("the choice is remembered as off", page.evaluate("localStorage.getItem('face_presence')") == "off")
    check("signed in: Space starts the tutor", start_tutor(page))
    page.evaluate("([t]) => { document.querySelector('#tutor-question').value = t; document.querySelector('#ask-tutor').click(); }", ['do:set_camera_detection:{"enabled": false}'])
    check("voice: 'turn the camera off' works", wait_fn(page, "document.querySelector('#tutor-answer').innerText.includes('Done, that worked.')", 8000))
    page.evaluate("document.querySelector('#tutor-answer').textContent = ''")
    page.evaluate("localStorage.removeItem('face_consent')")
    page.evaluate("([t]) => { document.querySelector('#tutor-question').value = t; document.querySelector('#ask-tutor').click(); }", ['do:set_camera_detection:{"enabled": true}'])
    check("voice cannot turn the camera on without the student's own explicit consent", wait_fn(page, "document.querySelector('#tutor-answer').innerText.includes('explicit permission')", 8000), page.inner_text("#tutor-answer"))
    browser.close()

finish()
