# Face sign-in (hands-free login for blind learners)

The sign-in page no longer asks anyone to type. The camera starts by itself, the page talks, and the learner is recognised by their face.

## What the learner experiences
1. The page loads and says: "Face sign-in. Please look at the camera." If needed it guides them: "move a little to your left", "closer", "I can see more than one person".
2. **Registered face** → "Welcome back, Ana. Signing you in." and the app opens. The camera is switched off.
3. **Face not recognised** (a new person, or a registered person the camera could not match) → after two looks the page asks: "I could not recognise you. Would you like me to create a new account for you? Please say yes or no."
   * **Yes** → the page explains that a numeric face print (no photo) will be saved, takes a steady look, asks "What is your first name?", repeats it back ("I heard Ana. Say yes…") and creates the account.
   * **No** → "Okay, I will not create an account. If you already have one, please face the camera…" and it looks again.
   * **Silence or an unclear answer** → asked again (up to 3 times), then "I have not created an account. I will look again." Nothing is ever created without a clear spoken yes.
4. Nobody is signed in unless the face matches.
5. After a deliberate **Sign out** the page waits 12 seconds before looking again, so the same person is not signed straight back in. With nobody in front of the camera for 3 minutes the camera switches off; saying "start" switches it on again (a key press or tap also works for a helper).
6. Teachers and helpers: **"Other ways to sign in"** (collapsed under the face panel) is the old email, password and passkey form. Teachers need it, because the teacher role comes from `TEACHER_EMAILS` and a face account has no real email.

## Answering without the microphone (added)
Voice recognition in Chrome and Edge depends on an online service and can silently catch nothing (no internet, blocked or wrong microphone, a Chrome without Indian-English recognition). Every question now has a second and third way to answer, so nobody gets stuck:
* **Yes / No questions:** the two buttons on screen, or the **Y** and **N** keys. The spoken prompt says so.
* **First name:** say it, or type it in the box on the screen (Enter sends it), or press **Skip the name**. Name confirmation ("I heard Ana") also has the Yes / No buttons and keys.
* If the microphone cannot work at all, the page says why and waits for a helper to type the name or press Skip.
* If Chrome has no `en-IN` recogniser the page retries with US English, and unusual microphone errors are shown on the "Heard:" line for a helper.
* Nothing is ever created without a clear yes (spoken, button or **Y**).

## How it works
* The browser (bundled face-api models, nothing from the internet) turns the camera picture into a 128-number face print. Only those numbers are sent to the server; no photo or video leaves the browser.
* `app/face_login.py` stores a few prints per account (`FaceProfile` table, created automatically at start), compares a new print with them, and returns the same session token as password sign-in.
  A match needs more than half of the 5 frames to agree on **one** person, each within distance 0.5 (`FACE_MATCH_THRESHOLD` in `.env`, 0.3 to 0.6; lower is stricter).
* Failed attempts are limited to 12 per 5 minutes per client address. Face accounts get an internal address `face-<random>@face.codelearn.invalid` and a password nobody knows.
* Deleting an account (`DELETE /api/me`) also deletes its face print.

## What changed in the project
| File | Change |
|---|---|
| `app/static/index.html` | Sign-in card: face panel on top; the old form moved into a collapsed `<details>`; loads `face-login.js`. |
| `app/static/face-login.js` | **New.** The whole hands-free flow. |
| `app/static/style.css` | Styles for the face panel appended at the end. |
| `app/static/app.js` | Small hooks only: `showAuth()` starts face sign-in, new `finishSignIn()`, sign-out flag, spoken help text, the old sign-in-page camera checkbox removed (null-safe). |
| `app/face_login.py` | **New.** `/api/face/login` and `/api/face/register`. |
| `app/main.py` | 3 lines: import, `include_router(...)`, and `FaceProfile` added to the delete-account list. |
| `app/static/vendor/face-api/` | Added the landmark and recognition models (about 6.5 MB). |
| `tests/` | `test_face_login.py`, `e2e_face_login.py`, `make_face_fixtures.py` are new. `e2e_face.py`, `e2e_a11y.py`, `e2e_common.py` adjusted for the new sign-in page. |

Everything else (lessons, tutor, editor, teacher pages, Settings) is unchanged. The optional **presence greeting** in Settings still works as before. Its README paragraph ("not a login method") describes that optional feature only; sign-in itself now uses face recognition.

## Things to know (please read)
* **Spoofing:** there is no liveness check. A clear photo or video of a registered person held to the camera can sign in as them. Fine for a supervised classroom; add liveness or a second factor before wider use.
* **Biometric data:** face prints are personal biometric data. Tell learners and guardians, keep `data/` private, and follow your institution's rules. Delete a learner's account to delete their print.
* **Listening:** the page asks for the microphone together with the camera when it starts, plays a short beep when it is listening, keeps listening for about 9 seconds (restarting if Chrome cuts off after silence) and shows what it heard on screen ("Heard: …") for a helper. If it cannot listen it says why: blocked microphone, no internet (Chrome and Edge send speech to an online service), or an unsupported browser (**Brave, Firefox and Safari do not work for voice**; use Chrome or Edge).
* **Browsers need a one-time OK:** the first visit asks for camera and microphone permission (choose Allow, "always"). A sighted helper can do this once per computer, or an administrator can pre-allow it with a browser policy. Use Chrome or Edge; voice commands need their speech recogniser.
* **Chrome does not speak until the page has had a click or key press.** Until then the messages are read by the learner's screen reader instead (the status line switches to a live region automatically). To make the voice work with no interaction at all, start Chrome or Edge with `--autoplay-policy=no-user-gesture-required` (for example in the desktop shortcut).
* After sign-in the app's own greeting and tutor are started the same way as before; the rest of the app still uses the Space bar as its main control.
* Poor light or a bad angle can make the page say it does not recognise a registered learner. It looks twice before asking whether to create an account, but a learner who registers twice gets two separate accounts.

## Tests
`python -m pytest -q tests/test_face_login.py` (backend). Browser: make the camera videos with `python tests/make_face_fixtures.py <folder with sample1..6.jpg> /tmp/faces` (the six demo photos from the npm package `@vladmandic/face-api`), start `tests/e2e_fake_gemini_server.py 8766` as described at the top of `tests/e2e_face_login.py`, then run `python tests/e2e_face_login.py`.
