"""Shared helpers for the real-browser suites (Playwright + Chromium)."""
import mimetypes
import os
import pathlib
import time

BASE = os.environ.get("E2E_BASE", "http://localhost:8766")
MON = pathlib.Path(os.environ.get("MONACO_DIR", "/tmp/mon/package/min"))
results = []

STUB_SPEECH = """
window.__spoken = [];
if (window.speechSynthesis) { window.speechSynthesis.speak = u => { window.__spoken.push(u.text); }; }
window.__streams = [];
(() => { const md = navigator.mediaDevices; if (!md) return; const orig = md.getUserMedia.bind(md);
  md.getUserMedia = async c => { if (window.__denyCamera && c && c.video) { const e = new Error('denied'); e.name = 'NotAllowedError'; throw e; }
    const s = await orig(c); if (c && c.video) window.__streams.push(s); return s; }; })();
"""


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""), flush=True)


def serve_monaco(route):
    rel = route.request.url.split("/min/", 1)[1].split("?")[0]
    f = MON / rel
    if f.exists():
        route.fulfill(body=f.read_bytes(), content_type=mimetypes.guess_type(str(f))[0] or "application/javascript", headers={"access-control-allow-origin": "*"})
    else:
        route.fulfill(status=404)


def new_context(browser, init=None, permissions=("microphone", "camera")):
    ctx = browser.new_context(viewport={"width": 1300, "height": 900}, permissions=list(permissions), base_url=BASE)
    ctx.route("https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/**", serve_monaco)
    ctx.add_init_script(STUB_SPEECH)
    # The e-mail/password form now sits inside <details id="auth-other"> under the face sign-in panel; these suites drive that form, so open it.
    ctx.add_init_script("document.addEventListener('DOMContentLoaded', () => { const d = document.querySelector('#auth-other'); if (d) d.open = true; });")
    if init:
        ctx.add_init_script(init)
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


def unique(prefix):
    return f"{prefix}{int(time.time() * 1000)}@example.com"


def finish():
    import sys
    failed = [n for n, ok in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed", flush=True)
    sys.exit(1 if failed else 0)
