# Code Learning Platform for Visually Impaired Learners

A voice-first Python learning platform. A Gemini Live voice tutor teaches, answers questions, navigates the website, and dictates code (always after the student's spoken confirmation). A Grok reviewer gives a second opinion on difficult bugs. Teachers manage and approve the curriculum; every student has a private learning record.

## 1. Install and run (Windows)

1. Install Python 3.10+ (tick "Add Python to PATH") and use Chrome or Edge.
2. Copy `.env.example` to `.env` and fill it in (see section 2). **Never share or commit `.env`.**
3. Double-click `start.bat` (creates `.venv`, installs requirements, starts the server).
4. Open **http://localhost:8000** (use `localhost`, not `127.0.0.1`, or passkeys will not work).
5. Optional but recommended: run `.venv\Scripts\python.exe tools\verify_live_services.py` to test your real Gemini, Grok and Groq keys (section 7).

Linux/macOS: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && .venv/bin/python -m uvicorn app.main:app --port 8000`.

Existing databases are upgraded automatically on start (new tables and columns are added; nothing is deleted).

## 2. Environment variables (`.env`)

| Variable | Required | Purpose |
|---|---|---|
| `JWT_SECRET` | yes | Long random string used to sign sessions. |
| `GEMINI_API_KEY` | yes (voice tutor) | Gemini Live tutor. Stays on the backend. |
| `GEMINI_LIVE_MODEL` | no | Default `gemini-3.8-live` (listed in Google's Live API docs). |
| `GROQ_API_KEY` / `GROQ_MODEL` | for the typed tutor | Groq text tutor, default model `openai/gpt-oss-120b`. |
| `GROK_API_KEY` / `GROK_MODEL` | for code review | xAI Grok reviewer. xAI's docs list `grok-4.7`, but this was **not** confirmed with a live call: run the verify script, which checks the model against your key's `/v1/models`. |
| `TEACHER_EMAILS` | yes for a teacher | Comma-separated emails that get the teacher role. Register with one of these emails to become a teacher. |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS` | passkeys | Defaults `localhost` and `http://localhost:8000`. Change both if you serve the app from another host or port. |
| `RUNNER_MODE` | recommended | `docker` (isolated, use for real students), `local` (restricted local process, NOT a security boundary) or `auto` (default: Docker if usable, else local). |
| `RUNNER_DOCKER_IMAGE` | no | Default `python:3.12-slim`. Run `docker pull python:3.12-slim` once. |
| `DATABASE_URL` | no | Default SQLite file in `data/`. |

Values in `.env` override Windows environment variables. Restart the server after editing `.env`. API keys are only read by the backend and are never sent to the browser.

## 3. Using it

**Space bar** (the main control, works on every page): tap to start the tutor or ask where you are; tap while it is speaking to interrupt it (it asks whether to continue); **hold** (about 0.35 s, configurable with `localStorage.space_hold_ms`) to talk and release to send. In the code editor and other text fields a short Space types a space; a long hold removes that space and starts push-to-talk without repeated spaces. **Control+Space** switches the microphone on and off for people who cannot hold a key. The microphone is released when the window loses focus. On the sign-in page, Space reads spoken help and holding it dictates your email address; the password is never dictated or read aloud. Settings has a "push-to-talk" checkbox (off = hands-free).

**Ask for things by voice**: "open my courses", "open the variables lesson", "next lesson", "go back", "open the code editor", "read my code", "go to line 3", "run my code", "how much have I completed?". The tutor can only use an allowlist of actions (`live_tools()` in `app/main.py`); the page performs each one and reports the real result, and the tutor is told never to claim success otherwise.

**Dictation**: say "a equals twenty"; the tutor proposes `a = 20`, reads it aloud and asks. Nothing is inserted until the student says yes (a "no" or "wait" blocks it). Replace line, delete line, undo, go to line and read lines are supported.

**Teaching method** (in the tutor's instructions and backed by the database): introduce, explain with an analogy and a tiny example, ask before opening the editor, read code line by line, check understanding, ask the student to explain in their own words. When a student struggles, the adaptive engine (`get_teaching_strategy`) picks an approach not already tried on that topic (simpler explanation, real-life analogy, different example, smaller steps), prefers what has helped that student before, tracks repeated questions, and enforces a hint ladder before any full answer. Mistakes are handled as: what you tried, what went wrong, why, hint, retry, run, explain, save.

**Teachers** (`TEACHER_EMAILS`): a Teacher page to add/edit/delete chapters, lessons and exercises, reorder, approve/reject and publish, upload materials, view student progress, reset a student's password, and **import/export the whole curriculum as JSON**. Imported lessons are drafts until approved and published; editing a lesson sends it back to draft. Students only see approved and published lessons. A mapping panel reports honestly how many topics have verified syllabus and textbook references.

**Student record** (private per account): lessons opened, completions, current chapter, where the lesson was left, questions and repeated questions, concepts needing revision, mistakes and improvements, exercise results, time spent (measured from real page activity, idle gaps ignored), strategies that helped, and a recommended next lesson with a reason plus suggested exercises. The tutor greets from this record only.

**Accounts**: password sign-in, passkeys (fingerprint, face or device PIN where the device supports it), sign out, change password in Settings, and **recovery without email**: a teacher issues a temporary password that the student then changes. Email-based recovery is not implemented (there is no mail service).

**One tutor.** There is a single AI tutor (Gemini Live). It teaches, answers, navigates, reads and runs code, checks exercises and records progress itself through an allowlist of real application actions (`live_tools()` in `app/main.py`): open page, open lesson/chapter/exercise, next/previous lesson and chapter, go back, where am I, read code/lines, run code, check an exercise, save progress (only with real evidence), progress and history, teaching strategy, code review (Grok), camera on/off. Typed questions go into the same live conversation as spoken ones (same memory, same tools, answer spoken and written). The older Groq typed tutor is used only if no Gemini key is configured. Grok is only a specialist reviewer: it never talks to the student, Gemini relays its findings. The backend validates every action and its arguments; the page performs it and reports the real result; nothing the model writes is ever executed as code or shell commands.

**Never stuck on "Thinking".** If the tutor stays silent for 25 seconds (configurable with `localStorage.tutor_timeout_ms`), the page says so aloud and in text, resets, and the student can ask again. Gemini stream closures reconnect automatically; API-key, model and network problems are explained in plain words. Requests to the server time out after 30 seconds instead of hanging.

**Camera (optional, off by default).** Turn it on with the checkbox on the sign-in page or in Settings. The browser first shows a plain explanation (presence only, nothing recorded, saved or sent, no identification), then asks for camera permission. A small detector that runs inside the browser (bundled in `app/static/vendor/face-api`, nothing is loaded from the internet) checks whether a face is present; as soon as one is seen the camera is switched off again. If you are already signed in, the tutor immediately says "Hello! What would you like to learn today?" (a fixed greeting, with no extra API request) and starts listening for your answer; if you are on the sign-in page it helps you sign in and greets you right after you do. It greets once per session however often you leave and return. It never recognises or identifies anyone, stores no images or templates, and is not a login method: sign in with your password or a passkey (a passkey can use Windows Hello face, Face ID or a fingerprint). If permission is denied, no camera exists, or no face is seen within 30 seconds, you are told and Space still starts the tutor. Browsers only allow speech after a key press or click, so after a fresh page load the greeting waits for your first key press. Turn it off with the checkbox, or say "turn the camera off". Turning it on by voice is refused unless you already gave permission yourself.

## 4. Curriculum status: sample content only

The built-in lessons are a small **sample**, not the college curriculum. The mapping to the college syllabus and the **Sumita Aurora** textbook has **not** been done, because the exact edition's table of contents and the syllabus were not supplied, and chapter names, page numbers and requirements must not be invented. To finish it: put your verified references into the textbook/syllabus fields (or import a JSON file, format = the output of "Export curriculum"), write original explanations (do not copy the textbook), review, approve and publish. The Teacher page shows "Not started / In progress / All mapped".

## 5. Code execution safety

Student code runs through `app/runner.py`. With `RUNNER_MODE=docker` each run is a throw-away container: no network, 128 MB, 0.5 CPU, 64 processes, read-only filesystem, all capabilities dropped, non-root, killed after the time limit. **Without Docker the fallback is a restricted local process, which is not a security boundary, and the app is not safe for untrusted students.** The Teacher page and `/api/health` show which mode is active. Docker mode is covered by unit tests of the exact command and failure handling but **was not run against a real Docker daemon** (none was available during development).

## 6. Tests and what they cover

```
python -m pytest -q                        # backend: mocked Gemini/Grok/Groq, real SQLite, real subprocess runner. Includes a fake that behaves like the real SDK (receive() ends after every turn)
node --test tests/test_gemini_live.js tests/test_face.js   # browser client (push-to-talk, interruptions, watchdog, reconnect, typed text, actions) and face presence
python tests/e2e_fake_gemini_server.py 8766      # starts the real backend with a fake model (needed by the browser suites below)
python tests/e2e_pipeline.py               # real Chromium + real client + real backend: PTT turns, navigation tool calls, stall/close recovery, one tutor
python tests/e2e_face.py                   # real Chromium + real bundled detector + fake camera: consent, presence, once-only greeting, denied, no face, off
python tests/e2e_a11y.py                   # keyboard-only operation, focus and screen-reader live-region announcements
python tests/axe_scan.py                   # automated axe-core accessibility scan of every page
python tests/e2e_browser.py                # Space bar everywhere, editor, dictation, passkeys, teacher, recovery, learning time
```
The browser suites need Playwright (`pip install playwright && playwright install chromium`), a local Monaco (`npm pack monaco-editor@0.52.2`, extract to `/tmp/mon`), axe-core for the scan, and two sample camera videos (see the top of `tests/e2e_face.py`). Start the server with `DATABASE_URL=sqlite:////tmp/e2e.db TEACHER_EMAILS=teacher@example.com WEBAUTHN_ORIGINS=http://localhost:8766`, and keep `TEACHER_EMAILS`/`WEBAUTHN_*` out of `.env` while testing, because `.env` overrides the environment. All of these use a FAKE model: they prove the application works around Gemini, not that Gemini answers well. Only `tools/verify_live_services.py` talks to the real services.

## 7. Verifying the real Gemini and Grok integrations

Automated tests use mocks. `tools/verify_live_services.py` calls the real services with your keys (no mocks): Gemini Live connect with the app's exact configuration, three consecutive spoken answers on one session, a real tool call; Grok model existence and a real code review; Groq; sandbox mode. Missing keys are reported as SKIPPED, never PASSED.

## 8. Frontend

The interface served at `/` is the vanilla-JS app in `app/static` (`index.html`, `app.js`, `gemini-live.js`, `style.css`). The React/Vite sources in `src/` are an older scaffold; `npm run build` now writes to `dist-react` so it can never overwrite `app/static`.

## 9. Android vibration companion

An Android phone can act as a vibration companion. In Settings enable phone haptics and choose **Pair phone**; run `adb reverse tcp:8000 tcp:8000`; on the phone open http://localhost:8000/phone, enter the six-digit code (valid 10 minutes, single use) and tap **Tap to enable and connect**. Keep the page in the foreground.

## 10. Privacy

Raw audio is streamed to Gemini for the live session and is not stored by this app. Conversation transcripts used for context and learning events are stored per student in the local database; `DELETE /api/me` (and the app's delete-account option) removes the account and all of its records.
