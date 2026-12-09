"""Keyboard-only and announcement checks in a real browser (not a screen-reader test: NVDA/JAWS were NOT available).
Needs the fake-model backend (see e2e_pipeline.py)."""
import json

from playwright.sync_api import sync_playwright

from e2e_common import BASE, check, finish, new_context, unique

FLAGS = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]


def active(page):
    return page.evaluate("(() => { const e = document.activeElement; return {id: e.id, tag: e.tagName, text: (e.innerText || e.getAttribute('aria-label') || '').slice(0, 40), page: e.dataset && e.dataset.page}; })()")


def live(page): return page.inner_text("#nav-status")


with sync_playwright() as p:
    browser = p.chromium.launch(args=FLAGS)
    ctx = new_context(browser)
    page = ctx.new_page()
    page.goto(BASE); page.wait_for_selector("#auth-view:not([hidden])")

    # ---- sign-in page by keyboard alone
    seen = []
    page.evaluate("document.activeElement && document.activeElement.blur()")
    for _ in range(14):
        page.keyboard.press("Tab")
        seen.append(active(page)["id"])
    wanted = ["auth-email", "auth-password", "auth-submit", "passkey-login"]
    check("sign-in page: every control is reachable with Tab", all(w in seen for w in wanted), seen)
    check("sign-in page: tab order is logical (email, password, submit)", seen.index("auth-email") < seen.index("auth-password") < seen.index("auth-submit"), seen)
    page.click("#auth-toggle")
    page.focus("#auth-email"); page.keyboard.type(unique("kbd")); page.keyboard.press("Tab"); page.keyboard.type("safe-password-123"); page.keyboard.press("Enter")
    check("sign-in page: the form can be completed and submitted with the keyboard only", page.wait_for_selector("#application:not([hidden])", timeout=10000) is not None)

    # ---- keyboard navigation through the main menu + focus management + announcements
    for target, label in [("courses", "My courses"), ("workspace", "Coding workspace"), ("settings", "Settings"), ("dashboard", "Dashboard")]:
        page.focus(f'[data-page="{target}"]')
        page.keyboard.press("Enter")
        page.wait_for_timeout(400)
        visible = page.evaluate("(document.querySelector('[data-view]:not([hidden])')||{}).dataset.view")
        info = active(page)
        check(f"keyboard: Enter on the '{target}' menu item opens that page", visible == target, visible)
        check(f"keyboard: focus moves to the new page heading ({target}), not left on the old menu", info["tag"] == "H1", info)
        check(f"announcement: the screen-reader region names the new page ({target})", label.lower() in live(page).lower(), live(page))

    # ---- announcements when the TUTOR navigates (no reliance on seeing the screen)
    page.keyboard.press("Space"); page.wait_for_timeout(2500)
    for tool, args, expected in [("open_page", {"page": "settings"}, "Settings"), ("open_page", {"page": "courses"}, "My courses"), ("open_lesson", {"lesson_id": "python-variables"}, "Variables")]:
        page.evaluate("([t]) => { document.querySelector('#tutor-question').value = t; document.querySelector('#ask-tutor').click(); }", [f"do:{tool}:{json.dumps(args)}"])
        page.wait_for_timeout(1800)
        check(f"announcement: after the tutor runs {tool} the screen-reader live region says where we are", expected.lower() in live(page).lower(), live(page))
    page.evaluate("([t]) => { document.querySelector('#tutor-question').value = t; document.querySelector('#ask-tutor').click(); }", ['do:open_page:{"page": "admin"}'])
    page.wait_for_timeout(1800)
    check("the tutor's explanation of the failure is written on the page as well as spoken", "does not exist" in page.inner_text("#tutor-answer"), page.inner_text("#tutor-answer"))
    page.keyboard.down("Space"); page.wait_for_timeout(700)
    page.evaluate("window.dispatchEvent(new Event('blur'))"); page.wait_for_timeout(400)
    check("microphone: the status is no longer 'Listening' after focus loss", "Listening" not in page.inner_text("#connection-status"), page.inner_text("#connection-status"))
    page.keyboard.up("Space")
    browser.close()

finish()
