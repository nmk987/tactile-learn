"""Automated accessibility scan (axe-core WCAG 2.0/2.1 A+AA and best-practice rules) of every page in a real Chromium.
Needs Playwright, a local axe-core (npm pack axe-core, extract to /tmp/axe; override with AXE_JS) and the fake-model backend (see e2e_pipeline.py).
Automated checks only: this is NOT a substitute for testing with a screen reader such as NVDA."""
import os
import sys

from playwright.sync_api import sync_playwright

from e2e_common import BASE, api_login, check, finish, new_context

AXE = os.environ.get("AXE_JS", "/tmp/axe/package/axe.min.js")
FLAGS = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]


def scan(page, label):
    page.wait_for_timeout(900)  # let entry animations finish so colours are the real ones
    page.add_script_tag(path=AXE)
    violations = page.evaluate("""async () => { const r = await axe.run(document, {runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21a','wcag21aa','best-practice']}});
      return r.violations.map(v => v.impact + ' ' + v.id + ' x' + v.nodes.length + ': ' + v.nodes.slice(0, 2).map(n => n.target.join(' ')).join(' | ')); }""")
    check(f"axe: {label} has no accessibility violations", not violations, violations)


def go(page, tool, args):
    return page.evaluate("([t, a]) => window.__live.opts.onAction(t, a)", [tool, args])


with sync_playwright() as p:
    browser = p.chromium.launch(args=FLAGS)
    ctx = new_context(browser)
    page = ctx.new_page()
    page.goto(BASE); page.wait_for_selector("#auth-view:not([hidden])")
    scan(page, "sign-in page")
    api_login(page, "axe-student@example.com")
    page.add_script_tag(content="""window.__live = {opts: null}; window.CodeLearnGeminiLive = class { constructor(o){ window.__live.opts = o; this.active = false; }
      async start(){ this.active = true; } setTalking(){} nudge(){} interrupt(){} stopPlayback(){} stop(){ this.active = false; } sendText(){ return true; } };""")
    page.keyboard.press("Space"); page.wait_for_timeout(300)
    scan(page, "dashboard")
    for label, tool, args in [("courses", "open_page", {"page": "courses"}), ("lesson", "open_lesson", {"lesson_id": "python-variables"}), ("chapter", "open_chapter", {"chapter_id": "python-foundations"})]:
        go(page, tool, args); scan(page, label)
    go(page, "open_page", {"page": "workspace"}); page.wait_for_function("window.monaco && document.querySelector('.monaco-editor')", timeout=30000); page.wait_for_timeout(500); scan(page, "code editor")
    go(page, "open_page", {"page": "settings"}); scan(page, "settings (with camera and password controls)")
    teacher = new_context(browser).new_page()
    api_login(teacher, "teacher@example.com"); teacher.click("#nav-teacher"); teacher.wait_for_selector('[data-form="new-chapter"]'); scan(teacher, "teacher page")
    browser.close()

finish()
