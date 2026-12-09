(() => {
  "use strict";
  // Hands-free face sign-in for the sign-in page. Nobody has to touch the keyboard, mouse or screen:
  //   1. the camera starts by itself and the page talks the person into the frame ("move a little to your left");
  //   2. a registered face is recognised and signed in;
  //   3. a face that is not recognised gets a spoken question: "Would you like me to create a new account? Say yes or no."
  //      Yes registers the face (the person then says their first name); no, or silence, never creates anything.
  // The recognition models run in this browser (bundled in /static/vendor/face-api, nothing comes from the internet).
  // Only a 128-number face print is sent to the server, never a photo or a video frame.
  const BASE = "/static/vendor/face-api";
  const $ = selector => document.querySelector(selector);
  const sleep = ms => new Promise(resolve => window.setTimeout(resolve, ms));
  const SAMPLES_LOGIN = 5, SAMPLES_REGISTER = 6;
  const SCAN_TIMEOUT_MS = 20000;          // one look for a face
  const DORMANT_AFTER_MS = 180000;        // nobody in front of the camera for this long: switch the camera off
  const SIGNED_OUT_FLAG = "face_signed_out";
  const SIGNED_OUT_PAUSE_MS = 12000;      // after "Sign out" do not sign the same person straight back in
  const WAKE = /\b(start|begin|wake|sign\s?in|log\s?in|hello|hi|hey|ready|again|scan)\b/;
  const YES = /\b(yes|yeah|yea|yep|yup|sure|okay|ok|please|correct|right|go ahead|do it|create)\b/;
  const NO = /\b(no|nope|nah|nay|don't|dont|do not|not|never|cancel|stop|wrong|incorrect)\b/;
  // Speech recognisers return a few guesses joined by " | ". The best guess counts first, and "no" wins over "yes" inside one guess ("not okay").
  function yesNo(text) {
    for (const guess of String(text || "").split("|").map(part => part.trim()).filter(Boolean)) {
      if (/\b(yes or no|say yes|would you like)\b/.test(guess)) continue; // the microphone heard the page's own question
      if (NO.test(guess)) return "no";
      if (YES.test(guess)) return "yes";
    }
    return "";
  }

  let host = null;            // { complete(result, { handsFree }) } supplied by app.js
  let run = 0;                // every start() gets a new number; stop() bumps it, which cancels the old run
  let active = false;
  let stream = null;
  let api = null;
  let recognition = null;
  let ttsBlocked = false;     // the browser refuses to speak until the page has had a click or key press
  let lastPrompt = "";
  let libraryPromise = null;
  const channel = { value: null, wake: null }; // the visible buttons, keys and name box for a helper; voice is the main route
  let choicesOn = false;      // the Yes / No buttons (and the Y / N keys) are live
  let nameOn = false;         // the typed-name box is live

  // ---------- speech out ----------
  function setStatus(text) {
    const node = $("#face-login-status");
    if (node) node.textContent = text;
  }
  function applyLiveMode() {
    // When the browser voice works, the page speaks and the screen reader stays quiet (no double talking over the microphone).
    // When it is blocked, the live region carries the message so a screen reader reads it.
    const node = $("#face-login-status");
    if (node) node.setAttribute("aria-live", ttsBlocked || !("speechSynthesis" in window) ? "assertive" : "off");
  }
  function speak(text) {
    lastPrompt = text;
    setStatus(text);
    return new Promise(resolve => {
      if (!("speechSynthesis" in window)) { ttsBlocked = true; applyLiveMode(); resolve(); return; }
      const synth = window.speechSynthesis;
      let finished = false;
      let timer = 0;
      const finish = () => { if (finished) return; finished = true; window.clearTimeout(timer); resolve(); };
      try {
        synth.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = "en-IN";
        utterance.rate = 0.95;
        utterance.onend = finish;
        utterance.onerror = event => { if (event.error === "not-allowed") { ttsBlocked = true; applyLiveMode(); } finish(); };
        timer = window.setTimeout(finish, 2500 + text.length * 90); // never wait forever for an event that may not come
        synth.speak(utterance);
      } catch { finish(); }
      applyLiveMode();
    });
  }
  const sayNow = text => { speak(text); }; // for hints while the camera keeps looking

  // ---------- speech in ----------
  const FATAL = ["not-allowed", "service-not-allowed", "audio-capture", "network"];
  let audioContext = null;
  function chime() { // a short beep that says "I am listening now", for a person who cannot see the screen
    try {
      audioContext = audioContext || new (window.AudioContext || window.webkitAudioContext)();
      audioContext.resume?.();
      const tone = audioContext.createOscillator(), volume = audioContext.createGain();
      tone.frequency.value = 880; volume.gain.value = 0.08;
      tone.connect(volume); volume.connect(audioContext.destination);
      tone.start(); tone.stop(audioContext.currentTime + 0.12);
    } catch { /* no sound is fine */ }
  }
  function showHeard(text) {
    const node = $("#face-login-heard");
    if (node) node.textContent = text ? `Heard: ${String(text).split("|")[0].trim()}` : "";
  }
  // Waits until the page has stopped talking, so the microphone does not hear the question itself.
  async function quiet() {
    const synth = window.speechSynthesis;
    for (let i = 0; i < 20 && synth?.speaking; i++) await sleep(100);
    await sleep(450);
  }
  // Listens for up to `ms`. Chrome ends a recognition after the first silence, so it is restarted until the time is up.
  // `accept(text)` can end the wait early (a clear yes/no does not need the person to finish the sentence).
  function listenOnce(ms = 8000, accept = null) {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition || navigator.brave) return { supported: false, promise: Promise.resolve({ text: "", error: "unsupported" }), abort() {} }; // Brave exposes it but it never works
    let rec = null, text = "", error = "", done = false, started = false, timer = 0, lang = "en-IN", resolveOuter = () => {};
    const deadline = Date.now() + ms;
    const promise = new Promise(resolve => { resolveOuter = resolve; });
    const finish = () => {
      if (done) return;
      done = true; window.clearTimeout(timer);
      try { rec?.abort(); } catch { /* already finished */ }
      if (recognition === rec) recognition = null;
      if (text) console.debug("[face sign-in] heard:", text);
      resolveOuter({ text, error: text ? "" : error });
    };
    const begin = () => {
      if (done) return;
      rec = new Recognition();
      rec.lang = lang; rec.interimResults = true; rec.maxAlternatives = 3; rec.continuous = false;
      rec.onstart = () => { if (!started) { started = true; chime(); } };
      rec.onresult = event => {
        const result = event.results?.[event.results.length - 1];
        if (!result) return;
        text = Array.from(result).map(item => item.transcript).join(" | ").toLowerCase();
        showHeard(text);
        if (result.isFinal || (accept && accept(text))) finish();
      };
      rec.onerror = event => {
        error = event.error || "error";
        if (error === "language-not-supported" && lang !== "en-US") { lang = "en-US"; error = ""; return; } // this Chrome has no Indian-English recogniser: onend restarts with US English
        if (FATAL.includes(error)) finish();
        else if (error !== "no-speech" && error !== "aborted") showHeard(`Microphone note: ${error}`); // a helper can see why nothing was caught
      };
      rec.onend = () => {
        if (done) return;
        if (text) { finish(); return; }
        if (Date.now() < deadline - 800 && !FATAL.includes(error)) window.setTimeout(begin, 150);
        else finish();
      };
      try { recognition = rec; rec.start(); } catch { error = "start-failed"; finish(); }
    };
    timer = window.setTimeout(() => { try { rec?.stop(); } catch { /* not running */ } window.setTimeout(finish, 1500); }, ms);
    begin();
    return { supported: true, promise, abort: finish };
  }
  // A spoken explanation when listening cannot work, or "" when it is fine (silence is not a problem).
  function micProblem(result) {
    switch (result.error) {
      case "unsupported": return "This browser cannot understand speech. Please use Google Chrome or Microsoft Edge.";
      case "not-allowed": case "service-not-allowed": return "The microphone is blocked for this page. Allow the microphone in the browser address bar, then reload the page.";
      case "audio-capture": return "I could not find a working microphone.";
      case "network": return "The speech recogniser could not reach its online service. Chrome and Edge need an internet connection to understand speech.";
      case "start-failed": return "The microphone could not be started.";
      default: return "";
    }
  }
  const micBlocked = result => micProblem(result) !== "";

  // ---------- camera and models ----------
  function loadLibrary() {
    if (!libraryPromise) {
      libraryPromise = (async () => {
        if (!window.faceapi) {
          await new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = `${BASE}/face-api.js`;
            script.onload = resolve;
            script.onerror = () => reject(new Error("The face recognition files could not be loaded."));
            document.head.appendChild(script);
          });
        }
        const faceapi = window.faceapi;
        await faceapi.tf?.ready?.();
        const nets = [faceapi.nets.tinyFaceDetector, faceapi.nets.faceLandmark68TinyNet, faceapi.nets.faceRecognitionNet];
        await Promise.all(nets.map(net => (net.isLoaded ? null : net.loadFromUri(BASE))));
        return faceapi;
      })().catch(error => { libraryPromise = null; throw error; });
    }
    return libraryPromise;
  }

  async function openCamera() {
    const video = $("#face-login-video");
    const wanted = { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" };
    try {
      // Ask for the microphone together with the camera, so the browser's permission question is answered once, up front,
      // and does not swallow the first spoken answer later. The microphone itself is released at once.
      stream = await navigator.mediaDevices.getUserMedia({ video: wanted, audio: true });
      stream.getAudioTracks().forEach(track => { track.stop(); stream.removeTrack(track); });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({ video: wanted, audio: false }); // camera only; a camera problem is reported by the caller
    }
    video.srcObject = stream;
    video.muted = true;
    await video.play();
  }
  function closeCamera() {
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    const video = $("#face-login-video");
    if (video) video.srcObject = null;
  }
  const distance = (a, b) => Math.sqrt(a.reduce((sum, value, index) => sum + (value - b[index]) ** 2, 0));

  // Looks until it has `count` good frames in a row of exactly one person, sitting in the middle of the picture and close enough.
  // Spoken hints tell a person who cannot see the screen how to move. Resolves with the face prints, or null on time-out / cancel.
  async function collect(count, myRun, timeoutMs) {
    const options = new api.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 });
    const video = $("#face-login-video");
    const startedAt = Date.now();
    let good = [], lastHint = "", lastHintAt = 0;
    const hint = (key, text) => {
      const now = Date.now();
      if (now - lastHintAt < 5000 && key !== "ok") return;
      if (key === lastHint && now - lastHintAt < 9000) return;
      lastHint = key; lastHintAt = now; sayNow(text);
    };
    while (run === myRun) {
      if (Date.now() - startedAt > timeoutMs) return null;
      let faces = [];
      try { faces = video.videoWidth ? await api.detectAllFaces(video, options).withFaceLandmarks(true).withFaceDescriptors() : []; } catch { faces = []; }
      if (run !== myRun) return null;
      if (faces.length === 0) { good = []; hint("none", "I cannot see you yet. Please face the camera."); }
      else if (faces.length > 1) { good = []; hint("many", "I can see more than one person. Please make sure only you are in front of the camera."); }
      else {
        const found = faces[0], box = found.detection.box, width = video.videoWidth;
        const size = box.width / width, centre = (box.x + box.width / 2) / width;
        // The picture is not mirrored: a face on the left of the picture is on the person's right, so they should move to their left.
        if (size < 0.2) { good = []; hint("near", "Please move a little closer to the camera."); }
        else if (size > 0.75) { good = []; hint("far", "Please move a little further back."); }
        else if (centre < 0.3) { good = []; hint("left", "Please move a little to your left."); }
        else if (centre > 0.7) { good = []; hint("right", "Please move a little to your right."); }
        else {
          if (good.length === 0) hint("ok", "Good. Please stay still.");
          good.push(Array.from(found.descriptor));
          if (good.length >= count) {
            if (good.every(print => distance(print, good[0]) < 0.45)) return good;
            good = []; // the frames disagree (someone moved or swapped): start the count again
          }
        }
      }
      await sleep(120);
    }
    return null;
  }

  // ---------- server ----------
  async function post(path, body) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, data, detail: typeof data.detail === "string" ? data.detail : "" };
    } catch {
      return { ok: false, status: 0, data: {}, detail: "I cannot reach the server." };
    } finally { window.clearTimeout(timer); }
  }

  // ---------- conversation pieces ----------
  function showChoices(visible, yesLabel = "Yes, create an account with my face", noLabel = "No, look again") {
    choicesOn = visible;
    const node = $("#face-login-choices");
    if (node) node.hidden = !visible;
    const yes = $("#face-create"), no = $("#face-retry");
    if (visible && yes) yes.textContent = yesLabel;
    if (visible && no) no.textContent = noLabel;
  }
  function showNameEntry(visible) {
    nameOn = visible;
    const row = $("#face-login-name-row"), input = $("#face-login-name");
    if (row) row.hidden = !visible;
    if (input && !visible) input.value = "";
  }
  // Names typed by a helper: letters, spaces, apostrophes and hyphens only, at most two words.
  function cleanTypedName(raw) {
    return String(raw || "").replace(/[^\p{L}\s'-]/gu, "").trim().split(/\s+/).filter(Boolean).slice(0, 2).join(" ").slice(0, 40);
  }
  function submitTypedName() {
    const input = $("#face-login-name");
    const name = cleanTypedName(input?.value);
    if (!name) { if (input) input.focus(); return; }
    channel.value = `name:${name}`;
    channel.wake?.();
  }
  // "name:Ana" -> "Ana", "skip" -> "" (typed or skipped by a helper); anything else -> null (not a name answer).
  function nameFromButton(value) {
    if (value === "skip") return "";
    if (typeof value === "string" && value.startsWith("name:")) return value.slice(5);
    return null;
  }
  function offerManualSignIn() { const details = $("#auth-other"); if (details) details.open = true; }

  // Waits for a spoken answer, or a press of a visible button (for a sighted helper). Returns { text, button } .
  async function hear(myRun, ms, accept) {
    const heard = listenOnce(ms, accept);
    const pressed = new Promise(resolve => { channel.wake = () => resolve({ button: channel.value }); if (channel.value) resolve({ button: channel.value }); });
    const winner = await Promise.race([heard.promise.then(result => ({ result })), pressed]);
    heard.abort();
    channel.wake = null;
    if (run !== myRun) return { cancelled: true };
    if (winner.button) { channel.value = null; return { button: winner.button }; }
    return { result: winner.result };
  }

  // Waits only for a button, key or typed name (no microphone). Resolves null on time-out or cancel.
  async function waitForButton(myRun, ms) {
    const pressed = new Promise(resolve => { channel.wake = () => resolve(channel.value); if (channel.value) resolve(channel.value); });
    const value = await Promise.race([pressed, sleep(ms).then(() => null)]);
    channel.wake = null;
    if (run !== myRun) return null;
    channel.value = null;
    return value;
  }

  // A face the server does not know (or could not match because of a bad look). Asks a plain yes/no question by voice.
  // Resolves "create" only after a clear spoken "yes" (or a helper pressing the button); "retry" for "no", silence or anything unclear.
  async function askUnknown(myRun) {
    showChoices(true);
    channel.value = null;
    let problem = "";
    for (let attempt = 0; attempt < 3 && run === myRun; attempt++) {
      showHeard("");
      await speak(attempt === 0
        ? "I could not recognise you. Would you like me to create a new account for you? Please say yes or no after the beep, or press the Y or N key."
        : "Sorry, I did not catch that. Say yes to create a new account, or no if you do not want one, after the beep. You can also press Y or N.");
      if (run !== myRun) return "retry";
      await quiet();
      const answer = await hear(myRun, 9000, text => yesNo(text) !== "");
      if (answer.cancelled) return "retry";
      if (answer.button) { showChoices(false); return answer.button; }
      const choice = yesNo(answer.result.text);
      if (choice === "yes") { showChoices(false); return "create"; }
      if (choice === "no") {
        showChoices(false);
        await speak("Okay, I will not create an account. If you already have one, please face the camera, keep still, and I will try again.");
        await sleep(2500);
        return "retry";
      }
      problem = micProblem(answer.result);
      if (problem) break;
    }
    if (run !== myRun) return "retry";
    offerManualSignIn();
    await speak(problem
      ? `${problem} A helper can use the buttons on the screen. I have not created an account. I will keep looking.`
      : "I did not hear an answer, so I have not created an account. I will look again.");
    showChoices(false);
    return "retry";
  }

  function cleanSpokenName(raw) {
    const first = String(raw || "").split("|")[0].trim().toLowerCase().replace(/[^\p{L}\s'-]/gu, "");
    const bare = first.replace(/^(hello |hi |hey )?(my name is|my name's|i am|i'm|im|it's|its|this is|call me|they call me)\s+/, "").trim();
    return bare.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0].toUpperCase() + word.slice(1)).join(" ").slice(0, 40);
  }

  // Asks the new person for their first name and checks it back. The name is optional: "" when it could not be understood.
  // Three ways to answer, whichever comes first: say it, type it in the box on the screen, or skip it with the button.
  async function askName(myRun) {
    showNameEntry(true);
    channel.value = null;
    try {
      for (let attempt = 0; attempt < 3 && run === myRun; attempt++) {
        await speak(attempt === 0
          ? "What is your first name? Please say it after the beep. A helper can also type it in the box on the screen."
          : "Please say your first name again, after the beep, or type it in the box on the screen.");
        if (run !== myRun) return "";
        await quiet();
        const answer = await hear(myRun, 9000);
        if (answer.cancelled) return "";
        const typed = nameFromButton(answer.button);
        if (typed !== null) return typed;
        if (answer.result && micBlocked(answer.result)) {
          // Voice cannot work here: say why, then wait for a helper to type the name or press Skip.
          await speak(`${micProblem(answer.result)} A helper can type the name in the box on the screen, or press Skip.`);
          const typedLate = nameFromButton(await waitForButton(myRun, 40000));
          return typedLate === null ? "" : typedLate;
        }
        const name = answer.result ? cleanSpokenName(answer.result.text) : "";
        if (!name) continue;
        showChoices(true, "Yes, keep this name", "No, say it again");
        channel.value = null;
        await speak(`I heard ${name}. Say yes to keep it, or no to say it again.`);
        if (run !== myRun) return "";
        await quiet();
        const confirm = await hear(myRun, 8000, text => yesNo(text) !== "");
        showChoices(false);
        if (confirm.cancelled) return "";
        const typedAfter = nameFromButton(confirm.button);
        if (typedAfter !== null) return typedAfter;
        if (confirm.button === "create" || yesNo(confirm.result?.text) === "yes") return name;
      }
      if (run === myRun) await speak("I will skip the name.");
      return "";
    } finally {
      showNameEntry(false);
      showChoices(false);
    }
  }

  // Registers the face the camera is looking at. Resolves true once signed in.
  async function register(myRun) {
    await speak("Okay. I will save a numeric print of your face on this server, so that you can sign in just by looking at the camera. No photo is kept. Please look straight at the camera and stay still.");
    if (run !== myRun) return false;
    const samples = await collect(SAMPLES_REGISTER, myRun, 25000);
    if (!samples) { if (run === myRun) await speak("I could not get a steady look at you. Let us start again."); return false; }
    const name = await askName(myRun);
    if (run !== myRun) return false;
    setStatus("Creating your account.");
    const response = await post("/api/face/register", { descriptors: samples, name });
    if (!response.ok) { await speak(response.detail || "I could not create the account. Let us try again."); return false; }
    await finish(response.data, myRun, `Your account is ready${response.data.name ? ", " + response.data.name : ""}. Next time, just look at the camera.`);
    return true;
  }

  async function finish(result, myRun, message) {
    closeCamera();
    await speak(message);
    if (run !== myRun) return;
    active = false;
    host.complete(result, { handsFree: true });
  }

  // ---------- the main loop ----------
  function explainCameraProblem(error) {
    offerManualSignIn();
    if (error?.name === "NotAllowedError" || error?.name === "SecurityError") return "The camera is blocked for this page. Allow the camera in the browser's address bar and reload the page. The email and password sign-in below still works.";
    if (error?.name === "NotFoundError" || error?.name === "OverconstrainedError") return "I could not find a camera. The email and password sign-in below still works.";
    return "The camera or the face recognition files could not be started. The email and password sign-in below still works.";
  }

  async function goDormant(myRun) {
    closeCamera();
    active = false;
    const button = $("#face-start");
    if (button) button.hidden = false;
    const cleanup = () => {
      document.removeEventListener("pointerdown", wake, true);
      document.removeEventListener("keydown", wake, true);
    };
    function wake() {
      cleanup();
      try { recognition?.abort(); } catch { /* not running */ }
      if (run === myRun) api_start();
    }
    document.addEventListener("pointerdown", wake, true);
    document.addEventListener("keydown", wake, true);
    await speak("I could not see anyone for a while, so the camera is off. Say: start, to begin face sign-in again.");
    // Nobody has to touch anything: saying "start" (or similar) wakes it. A key press or tap still works for a helper.
    while (run === myRun) {
      const result = await listenOnce(10000).promise;
      if (run !== myRun) { cleanup(); return; }
      if (WAKE.test(result.text)) { wake(); return; }
      if (micBlocked(result)) { await speak(`${micProblem(result)} Press any key or tap the screen to start face sign-in again.`); return; }
      await sleep(300);
    }
    cleanup();
  }

  async function loop(myRun) {
    try {
      const signedOut = sessionStorage.getItem(SIGNED_OUT_FLAG);
      if (signedOut) {
        sessionStorage.removeItem(SIGNED_OUT_FLAG);
        await speak("You have signed out. Face sign-in will start again in a few seconds.");
        await sleep(SIGNED_OUT_PAUSE_MS);
        if (run !== myRun) return;
      }
      setStatus("Starting the camera.");
      try {
        await openCamera();
        api = await loadLibrary();
      } catch (error) {
        closeCamera();
        active = false;
        await speak(explainCameraProblem(error));
        return;
      }
      if (run !== myRun) return;
      await speak("Face sign-in. Please look at the camera. I will sign you in when I recognise you.");
      let lastSeen = Date.now();
      let misses = 0;
      while (run === myRun) {
        if (Date.now() - lastSeen > DORMANT_AFTER_MS) { await goDormant(myRun); return; }
        setStatus("Looking for you. Please face the camera.");
        const probes = await collect(SAMPLES_LOGIN, myRun, SCAN_TIMEOUT_MS);
        if (run !== myRun) return;
        if (!probes) continue;
        lastSeen = Date.now();
        setStatus("Checking.");
        const response = await post("/api/face/login", { descriptors: probes });
        if (response.ok) { await finish(response.data, myRun, `Welcome${response.data.name ? " back, " + response.data.name : ""}. Signing you in.`); return; }
        if (response.status === 401) {
          // One bad look (light, angle) must not push a registered person towards making a second account: look once more first.
          misses += 1;
          if (misses < 2) { await speak("I did not recognise you. Let me look once more."); continue; }
          misses = 0;
          const choice = await askUnknown(myRun);
          if (choice === "create" && await register(myRun)) return;
          continue;
        }
        if (response.status === 429) { await speak(response.detail); await sleep(60000); continue; }
        await speak(response.detail || "Something went wrong. I will try again.");
        await sleep(4000);
      }
    } catch (error) {
      if (run !== myRun) return;
      console.error(error);
      closeCamera();
      active = false;
      offerManualSignIn();
      await speak("Face sign-in stopped because of a problem. The email and password sign-in below still works.");
    }
  }

  function api_start(options) {
    if (options) host = options;
    const view = $("#auth-view");
    if (!host || !view || view.hidden || active) return;
    if (!navigator.mediaDevices?.getUserMedia) { offerManualSignIn(); setStatus("This browser cannot use the camera. Use the email and password sign-in below."); return; }
    active = true;
    run += 1;
    const button = $("#face-start");
    if (button) button.hidden = true;
    applyLiveMode();
    loop(run);
  }

  function stop() {
    run += 1;
    active = false;
    channel.value = null;
    channel.wake?.();
    try { recognition?.abort(); } catch { /* not running */ }
    recognition = null;
    closeCamera();
    showChoices(false);
    showNameEntry(false);
  }

  // Speech is only allowed once the page has had a click or key press. If that is what stopped the voice, say the last message again.
  const unlockSpeech = () => { if (ttsBlocked && active) { ttsBlocked = false; applyLiveMode(); speak(lastPrompt); } };
  document.addEventListener("pointerdown", unlockSpeech, true);
  document.addEventListener("keydown", unlockSpeech, true);
  window.addEventListener("pagehide", stop);
  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target.closest("#face-create, #face-retry, #face-start, #face-name-ok, #face-name-skip") : null;
    if (!target) return;
    if (target.id === "face-start") { api_start(); return; }
    if (target.id === "face-name-ok") { submitTypedName(); return; }
    if (target.id === "face-name-skip") { channel.value = "skip"; channel.wake?.(); return; }
    channel.value = target.id === "face-create" ? "create" : "retry";
    channel.wake?.();
  });

  // Keys for a person (or helper) who prefers the keyboard: Y = yes, N = no, while a yes/no question is on the screen.
  document.addEventListener("keydown", event => {
    if (!choicesOn || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.target instanceof Element && event.target.closest("input,textarea,select")) return;
    const key = String(event.key || "").toLowerCase();
    if (key !== "y" && key !== "n") return;
    event.preventDefault();
    channel.value = key === "y" ? "create" : "retry";
    channel.wake?.();
  }, true);
  // The typed-name box: Enter sends it.
  document.addEventListener("keydown", event => {
    if (!nameOn || event.key !== "Enter" || !(event.target instanceof Element) || event.target.id !== "face-login-name") return;
    event.preventDefault();
    submitTypedName();
  }, true);

  window.CodeLearnFaceLogin = { start: api_start, stop, get active() { return active; }, _test: { yesNo, cleanSpokenName, cleanTypedName, nameFromButton } };
})();
