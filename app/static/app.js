(() => {
  "use strict";

  const API = "";
  const DEFAULT_SETTINGS = { speech_rate: 0.95, voice_language: "en-IN", auto_speak_answers: true, high_contrast: false, font_scale: "normal", haptic_short_ms: 80, haptic_long_ms: 400, haptic_quick_ms: 70, haptic_gap_ms: 70 };
  const savedVoiceGuide = localStorage.getItem("voice_guide_enabled");
  const savedGeminiVoice = localStorage.getItem("gemini_live_voice");
  const VOICE_STATES = {
    greeting: { prompt: "Press Space to begin voice guide.", accepted: ["space", "start", "begin"] },
    awaiting_topic: { prompt: "What would you like to learn today? Hold Space and speak.", accepted: ["chapter", "lesson", "topic", "continue"] },
    confirm_start: { prompt: "Shall we start the lesson? Hold Space and say yes or no.", accepted: ["yes", "no"] },
    teaching: { prompt: "Shall I continue?", accepted: ["yes", "continue", "okay", "repeat", "no"] },
    check_understanding: { prompt: "Did you understand? Hold Space and say yes, no, or repeat.", accepted: ["yes", "no", "repeat"] },
    practice: { prompt: "Shall I open the editor so you can try it?", accepted: ["yes", "no", "next lesson"] },
    next_lesson: { prompt: "Shall we go to the next lesson?", accepted: ["yes", "no"] },
    question_return: { prompt: "Shall we go back to the lesson?", accepted: ["yes", "no", "continue"] },
  };
  const state = { token: sessionStorage.getItem("access_token"), courses: [], settings: { ...DEFAULT_SETTINGS }, progress: { completed_lessons: 0, total_lessons: 0, percentage: 0 }, page: "dashboard", course: null, lesson: null, editor: null, code: "print('Hello, world!')\n", editorReady: false, authMode: "login", recognition: null, voiceGuideEnabled: savedVoiceGuide === null ? true : savedVoiceGuide === "true", conversationMode: false, liveVoice: ["Kore", "Puck"].includes(savedGeminiVoice) ? savedGeminiVoice : "Kore", liveTutor: null, geminiConfigured: null, conversationTurns: [], tutorRequestsPending: 0, talkingAmount: localStorage.getItem("talking_amount") || "short", voiceURI: localStorage.getItem("speech_voice_uri") || "", voices: [], voiceGuideActive: false, guideState: "greeting", listening: false, speaking: false, spaceTimer: null, listenDelayTimer: null, stepSilenceTimer: null, spaceLongPress: false, spaceDown: false, suppressSpaceClick: false, fallbackChoices: [], lastChunk: "", lastLessonChunk: "", lessonSteps: [], lessonStepIndex: 0, phraseLast: {}, lastLessonId: localStorage.getItem("voice_guide_last_lesson"), recognitionHandled: false, recognitionResult: "", recognitionAttempt: 0, recognitionFailures: 0, failedAttempt: 0, lastRecognitionCode: "", lastSpeechEndedAt: 0, speechGeneration: 0 };

  const conversationalPhrases = {
    acknowledge: ["Got it.", "Great.", "Nice.", "Okay.", "I hear you."],
    encourage: ["Good try.", "You're getting there.", "That's a solid start.", "Nice work.", "You're doing well."],
    continue: ["Want to hear the next part?", "Shall we keep going?", "Ready for the next bit?", "Want me to continue?", "Should we try the next step?"],
    reexplain: ["Let's try that a simpler way.", "No worries. Here's an everyday example.", "That's okay. Let's make it simpler.", "Let's look at it from another angle.", "We can take this one small step at a time."],
  };
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const escapeHTML = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
  const announce = message => { const region = $("#live-status"); region.hidden = false; $("#caption-app").textContent = message ? `CodeLearn: ${message}` : ""; };
  const captionLearner = message => { const region = $("#live-status"); region.hidden = false; $("#caption-learner").textContent = message ? `You: ${message}` : ""; };
  function logRecognition(eventName, detail = "") {
    const raw = detail || state.recognitionResult || "(none)";
    const stateName = state.guideState;
    const line = `Voice debug: event=${eventName}; raw transcript=${raw}; current state=${stateName}`;
    $("#live-status").hidden = false;
    $("#caption-debug").textContent = line;
    console.log(line);
  }
  const announceError = message => { const region = $("#error-status"); region.textContent = ""; window.setTimeout(() => { region.textContent = message; }, 25); };

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), options.timeoutMs || 30000);
    let response;
    try {
      response = await fetch(`${API}${path}`, { ...options, headers, signal: controller.signal });
    } catch (error) {
      throw new Error(error?.name === "AbortError" ? "The server took too long to answer. Please try again." : "Cannot reach the server. Check your connection and try again.");
    } finally {
      window.clearTimeout(timer);
    }
    if (response.status === 401 && state.token) {
      state.token = null;
      sessionStorage.removeItem("access_token");
      showAuth();
      throw new Error("Your session ended. Please sign in again.");
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.detail || `Request failed (${response.status}).`);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  function showAuth(message = "") {
    $("#application").hidden = true;
    $("#auth-view").hidden = false;
    $("#auth-error").hidden = !message;
    $("#auth-error").textContent = message;
    $("#auth-title").textContent = state.authMode === "register" ? "Create your account" : "Welcome to CodeLearn";
    $("#auth-description").textContent = state.authMode === "register" ? "Create an account to save your learning progress." : "Just look at the camera. You do not need to touch anything.";
    $("#auth-submit").textContent = state.authMode === "register" ? "Create account" : "Sign in";
    $("#auth-toggle").textContent = state.authMode === "register" ? "I already have an account" : "Create an account";
    $("#auth-password").autocomplete = state.authMode === "register" ? "new-password" : "current-password";
    window.CodeLearnFaceLogin?.start({ complete: finishSignIn }); // hands-free face sign-in (face-login.js)
  }

  // Used by face sign-in. It does the same as a successful password sign-in, then (hands-free) starts the tutor's greeting.
  async function finishSignIn(result, { handsFree = false } = {}) {
    window.CodeLearnFaceLogin?.stop();
    state.token = result.access_token;
    sessionStorage.setItem("access_token", state.token);
    $("#auth-view").hidden = true;
    $("#application").hidden = false;
    await loadApplication();
    if (handsFree && state.token) greetFromFace();
  }

  async function onAuthSubmit(event) {
    event.preventDefault();
    const submit = $("#auth-submit");
    submit.disabled = true;
    $("#auth-error").hidden = true;
    try {
      const payload = { email: $("#auth-email").value.trim(), password: $("#auth-password").value };
      const result = await request(state.authMode === "register" ? "/api/register" : "/api/login", { method: "POST", body: JSON.stringify(payload) });
      state.token = result.access_token;
      sessionStorage.setItem("access_token", state.token);
      $("#auth-password").value = "";
      $("#auth-view").hidden = true;
      $("#application").hidden = false;
      await loadApplication();
    } catch (error) {
      $("#auth-error").hidden = false;
      $("#auth-error").textContent = error.message || "Unable to sign in.";
    } finally {
      submit.disabled = false;
    }
  }

  async function loadApplication() {
    try {
      const [courses, settings, progress] = await Promise.all([request("/api/courses"), request("/api/settings"), request("/api/progress")]);
      state.courses = courses;
      state.settings = { ...DEFAULT_SETTINGS, ...settings };
      if (!localStorage.getItem("speech_rate") && Number(settings.speech_rate) === 0.9) state.settings.speech_rate = 0.95;
      state.progress = progress;
      const me = await request("/api/me").catch(() => ({ role: "student" }));
      state.role = me.role;
      $("#nav-teacher").hidden = me.role !== "teacher";
      $("#profile-role").textContent = me.role === "teacher" ? "Teacher" : "Student";
      startHeartbeat();
      if (state.faceEnabled && !state.faceGreeted) { if (state.faceSeen) greetFromFace(); else startFaceDetection(); }
      $("#push-to-talk").checked = (state.pushToTalk ??= localStorage.getItem("push_to_talk") !== "false");
      applySettings();
      renderDashboard();
      renderCourses();
      setPage("dashboard");
      refreshConnection();
      $("#voice-guide-enabled").checked = state.voiceGuideEnabled;
      $("#voice-guide-start").disabled = !state.voiceGuideEnabled;
      $("#voice-guide-start").textContent = state.voiceGuideActive ? "Exit voice guide" : "Press Space to begin voice guide";
      renderSpeechVoices();
      if (state.voiceGuideEnabled) $("#voice-guide-start").focus();
      announce("Learning data loaded.");
    } catch (error) {
      announceError(error.message || "Unable to load your learning data.");
      if (!state.token) showAuth(error.message);
    }
  }

  async function refreshConnection() {
    try {
      const health = await request("/api/health");
      const textTutorReady = health?.groq_configured !== false;
      const liveTutorReady = health?.gemini_live_configured === true;
      state.geminiConfigured = liveTutorReady;
      $("#connection-dot").classList.toggle("offline", !textTutorReady && !liveTutorReady);
      if (textTutorReady && liveTutorReady) $("#connection-status").textContent = "Tutors connected";
      else if (liveTutorReady) $("#connection-status").textContent = "Gemini Live ready; text tutor needs Groq key";
      else if (textTutorReady) $("#connection-status").textContent = "Text tutor ready; Gemini Live needs key";
      else $("#connection-status").textContent = "Add Groq and Gemini API keys";
    } catch {
      $("#connection-dot").classList.add("offline");
      $("#connection-status").textContent = "Tutor unavailable";
    }
  }

  function applySettings() {
    document.body.classList.toggle("high-contrast", Boolean(state.settings.high_contrast));
    document.body.classList.toggle("text-large", state.settings.font_scale === "large");
    document.body.classList.toggle("text-largest", state.settings.font_scale === "largest");
    $("#speech-rate").value = state.settings.speech_rate;
    $("#speech-rate-value").textContent = Number(state.settings.speech_rate).toFixed(1);
    $("#voice-language").value = state.settings.voice_language;
    $("#talking-amount").value = state.talkingAmount;
    $("#auto-speak").checked = Boolean(state.settings.auto_speak_answers);
    $("#text-size").value = state.settings.font_scale;
    $("#high-contrast").checked = Boolean(state.settings.high_contrast);
    $("#voice-guide-enabled").checked = state.voiceGuideEnabled;
    $("#conversation-mode-enabled").checked = state.conversationMode;
    $("#gemini-voice").value = state.liveVoice;
  }

  function saveSettings(event) {
    event.preventDefault();
    const payload = {
      ...state.settings,
      speech_rate: Number($("#speech-rate").value),
      voice_language: $("#voice-language").value,
      auto_speak_answers: $("#auto-speak").checked,
      font_scale: $("#text-size").value,
      high_contrast: $("#high-contrast").checked,
    };
    state.voiceGuideEnabled = $("#voice-guide-enabled").checked;
    const conversationMode = $("#conversation-mode-enabled").checked;
    state.talkingAmount = $("#talking-amount").value;
    state.liveVoice = $("#gemini-voice").value;
    localStorage.setItem("talking_amount", state.talkingAmount);
    localStorage.setItem("gemini_live_voice", state.liveVoice);
    if (conversationMode !== state.conversationMode) setConversationMode(conversationMode);
    state.voiceURI = $("#speech-voice").value || state.voiceURI;
    localStorage.setItem("speech_voice_uri", state.voiceURI);
    localStorage.setItem("speech_rate", String(payload.speech_rate));
    localStorage.setItem("voice_guide_enabled", String(state.voiceGuideEnabled));
    $("#voice-guide-start").disabled = !state.voiceGuideEnabled;
    if (!state.voiceGuideEnabled && state.voiceGuideActive) exitVoiceGuide();
    request("/api/settings", { method: "PUT", body: JSON.stringify(payload) }).then(settings => {
      state.settings = { ...DEFAULT_SETTINGS, ...settings };
      applySettings();
      renderSpeechVoices();
      announce("Settings saved.");
    }).catch(error => announceError(error.message || "Settings could not be saved."));
  }

  function normalizedLanguage(language) { return String(language || "").toLowerCase().replace(/_/g, "-"); }

  function voiceLanguageOrder() {
    return [...new Set([state.settings.voice_language || "en-IN", "en-IN", "en-GB", "en-US"].map(normalizedLanguage))];
  }

  function choosePreferredVoice() {
    const voices = state.voices;
    const order = voiceLanguageOrder();
    const natural = voice => /natural|online/i.test(voice.name || "");
    const matches = (voice, language) => normalizedLanguage(voice.lang) === language || normalizedLanguage(voice.lang).startsWith(`${language}-`);
    for (const language of order) {
      const candidates = voices.filter(voice => matches(voice, language));
      const preferred = candidates.find(natural);
      if (preferred) return preferred;
    }
    for (const language of order) {
      const matching = voices.find(voice => matches(voice, language));
      if (matching) return matching;
    }
    return voices.find(natural) || voices[0] || null;
  }

  function renderSpeechVoices() {
    if (!("speechSynthesis" in window)) return;
    state.voices = window.speechSynthesis.getVoices();
    const select = $("#speech-voice");
    if (!select) return;
    const currentURI = state.voiceURI;
    select.replaceChildren();
    if (!state.voices.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No speech voices available";
      select.append(option);
      return;
    }
    for (const voice of state.voices) {
      const option = document.createElement("option");
      option.value = voice.voiceURI;
      option.textContent = `${voice.name} (${voice.lang})`;
      select.append(option);
    }
    const selected = state.voices.find(voice => voice.voiceURI === currentURI) || choosePreferredVoice();
    if (selected) {
      state.voiceURI = selected.voiceURI;
      select.value = selected.voiceURI;
      localStorage.setItem("speech_voice_uri", selected.voiceURI);
    }
  }

  function setPreferredVoiceForLanguage() {
    state.settings.voice_language = $("#voice-language").value;
    state.voiceURI = "";
    renderSpeechVoices();
  }

  function setPage(page) {
    if (!state.navigatingBack && state.page && state.page !== page) {
      (state.pageHistory ||= []).push(state.page);
      if (state.pageHistory.length > 20) state.pageHistory.shift();
    }
    state.page = page;
    $$('[data-view]').forEach(section => { section.hidden = section.dataset.view !== page; });
    $$(".nav-button").forEach(button => button.classList.toggle("active", button.dataset.page === page || (page === "course" && button.dataset.page === "courses") || (page === "lesson" && button.dataset.page === "courses")));
    const labels = { teacher: "Teacher", dashboard: "Dashboard", courses: "My courses", course: state.course?.title || "Course", lesson: state.lesson?.title || "Lesson", workspace: "Coding workspace", settings: "Settings" };
    $("#breadcrumb").innerHTML = `<span>Learning</span><span aria-hidden="true">/</span><strong>${escapeHTML(labels[page] || "Dashboard")}</strong>`;
    if (page === "workspace") ensureEditor();
    if (page === "teacher") renderTeacher();
    window.scrollTo({ top: 0, behavior: "smooth" });
    announce(`${labels[page] || "Dashboard"} page.`);
    // Screen readers: say where we are in a region that status messages never overwrite, and move focus into the new page.
    const navStatus = $("#nav-status");
    navStatus.textContent = "";
    window.setTimeout(() => { navStatus.textContent = `${labels[page] || "Dashboard"} page.`; }, 30);
    const heading = document.querySelector(`[data-view="${page}"] h1`);
    if (heading && !state.keepFocus) { heading.setAttribute("tabindex", "-1"); heading.focus({ preventScroll: true }); }
  }

  function renderDashboard() {
    const completed = Number(state.progress.completed_lessons || 0);
    const total = Number(state.progress.total_lessons || 0);
    const percentage = Number(state.progress.percentage || 0);
    $("#stat-completed").textContent = completed;
    $("#stat-progress").textContent = `${percentage}%`;
    $("#stat-courses").textContent = state.courses.length;
    $("#overview-percent").textContent = `${percentage}%`;
    $("#overview-copy").textContent = completed ? "You are making good progress. Keep going." : "Complete a lesson to get started.";
    $("#overview-done").textContent = `${completed} ${completed === 1 ? "lesson" : "lessons"} completed`;
    $("#overview-total").textContent = `${total} ${total === 1 ? "lesson" : "lessons"} total`;
    $("#overview-bar").style.width = `${Math.max(0, Math.min(100, percentage))}%`;
    $(".overview-card .progress-track").setAttribute("aria-valuenow", String(percentage));
    const next = state.courses.flatMap(course => (course.lessons || []).filter(lesson => !lesson.completed).map(lesson => ({ course, lesson })))[0];
    $("#next-lesson-title").textContent = next ? next.lesson.title : state.courses.length ? "All caught up" : "Your next lesson";
    $("#next-lesson-description").textContent = next ? `${next.course.title} · ${next.lesson.duration || "Self-paced"}. ${next.lesson.summary || next.course.description}` : state.courses.length ? "You have completed every available lesson. Explore another course." : "Choose a course to find your next step.";
    $("#next-lesson-button").textContent = next ? "Continue lesson →" : "Explore courses →";
    $("#next-lesson-button").onclick = () => next ? openLesson(next.course, next.lesson.id) : setPage("courses");
    $("#dashboard-courses").innerHTML = state.courses.slice(0, 3).map(courseCard).join("") || emptyCourses();
    bindCourseCards($("#dashboard-courses"));
    $("#footer-progress").textContent = `${completed} of ${total} lessons completed`;
  }

  function courseCard(course) {
    const progress = Number(course.progress || 0);
    const icon = course.category === "Practice" ? "<>" : course.title.toLowerCase().includes("data") ? "{}" : "Py";
    return `<article class="course-card"><div class="course-card-top"><span class="course-icon" aria-hidden="true">${icon}</span><span class="level-pill">${escapeHTML(course.level || "All levels")}</span></div><h3 aria-level="2">${escapeHTML(course.title)}</h3><p>${escapeHTML(course.description)}</p><div class="course-meta">${Number(course.lesson_count || (course.lessons || []).length)} lessons · ${escapeHTML(course.duration || "Self-paced")}</div><div class="course-card-bottom"><button class="text-button" type="button" data-course-id="${escapeHTML(course.id)}">Explore <span aria-hidden="true">&#8594;</span></button><span class="muted">${progress}%</span></div><div class="course-progress" role="progressbar" aria-label="${escapeHTML(course.title)} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><span style="width:${progress}%"></span></div></article>`;
  }

  function emptyCourses() { return `<div class="surface-card" style="padding:24px"><p class="muted">No courses are available yet.</p></div>`; }

  function renderCourses() {
    $("#courses-grid").innerHTML = state.courses.map(courseCard).join("") || emptyCourses();
    bindCourseCards($("#courses-grid"));
  }

  function bindCourseCards(root) {
    $$('[data-course-id]', root).forEach(button => button.addEventListener("click", () => {
      state.course = state.courses.find(course => course.id === button.dataset.courseId) || null;
      if (state.course) renderCourseDetail(state.course);
    }));
  }

  function renderCourseDetail(course) {
    $("#detail-category").textContent = String(course.category || course.level || "COURSE").toUpperCase();
    $("#detail-title").textContent = course.title;
    $("#detail-description").textContent = course.description;
    $("#detail-progress-pill").textContent = `${Number(course.progress || 0)}% complete`;
    const lessons = course.lessons || [];
    $("#lesson-count").textContent = `${lessons.length} lessons`;
    $("#lesson-list").innerHTML = lessons.map((lesson, index) => `<article class="lesson-row"><span class="lesson-number ${lesson.completed ? "completed" : ""}" aria-label="${lesson.completed ? "Completed" : `Lesson ${index + 1}`}">${lesson.completed ? "&#10003;" : index + 1}</span><div class="lesson-row-copy"><h3 aria-level="2">${escapeHTML(lesson.title)}</h3><p>${escapeHTML(lesson.duration || "Self-paced")} · ${escapeHTML(lesson.summary || lesson.content || "")}</p></div>${lesson.completed ? '<span class="completed-label">Completed</span>' : '<span></span>'}<button class="button button-secondary" type="button" data-open-lesson="${escapeHTML(lesson.id)}">Open lesson</button></article>`).join("") || `<p class="muted">No lessons in this course yet.</p>`;
    $$('[data-open-lesson]', $("#lesson-list")).forEach(button => button.addEventListener("click", () => openLesson(course, button.dataset.openLesson)));
    setPage("course");
  }

  async function openLesson(course, lessonId) {
    try {
      const lesson = await request(`/api/lessons/${encodeURIComponent(lessonId)}`);
      state.course = course;
      state.lesson = lesson;
      state.code = lesson.code || "";
      state.lastLessonId = lesson.id;
      localStorage.setItem("voice_guide_last_lesson", lesson.id);
      $("#lesson-meta").textContent = `${String(course.category || course.level || "LESSON").toUpperCase()} · ${lesson.duration || "Self-paced"}`;
      $("#lesson-title").textContent = lesson.title;
      $("#lesson-summary").textContent = lesson.summary || "";
      $("#lesson-body").innerHTML = String(lesson.content || "").split(/\n\s*\n/).map(paragraph => `<p>${escapeHTML(paragraph).replace(/\n/g, "<br>")}</p>`).join("");
      $("#lesson-task").textContent = lesson.task || "Practice the ideas from this lesson in the coding workspace.";
      $("#lesson-complete").textContent = lesson.completed ? "Completed" : "Mark lesson complete";
      $("#lesson-complete").disabled = Boolean(lesson.completed);
      $("#lesson-back").onclick = () => renderCourseDetail(course);
      setPage("lesson");
      $("#lesson-title").focus();
    } catch (error) {
      announceError(error.message || "Lesson could not be opened.");
    }
  }

  async function completeLesson() {
    if (!state.lesson || state.lesson.completed) return;
    const button = $("#lesson-complete");
    button.disabled = true;
    try {
      await request(`/api/lessons/${encodeURIComponent(state.lesson.id)}/complete`, { method: "POST" });
      state.lesson.completed = true;
      button.textContent = "Completed";
      const currentCourse = state.courses.find(course => course.id === state.course.id);
      const currentLesson = currentCourse?.lessons?.find(lesson => lesson.id === state.lesson.id);
      if (currentLesson) currentLesson.completed = true;
      await reloadLearningData();
      announce("Lesson marked complete.");
      speak("Lesson complete.");
    } catch (error) {
      button.disabled = false;
      announceError(error.message || "Lesson could not be marked complete.");
    }
  }

  async function reloadLearningData() {
    const [courses, progress] = await Promise.all([request("/api/courses"), request("/api/progress")]);
    state.courses = courses;
    state.progress = progress;
    renderDashboard();
    renderCourses();
    if (state.course) state.course = state.courses.find(course => course.id === state.course.id) || state.course;
  }

  function ensureEditor() {
    if (state.editorReady) {
      if (state.editor) state.editor.layout();
      return;
    }
    if (!window.require) {
      announceError("The code editor could not load. Check your internet connection and reload the page.");
      return;
    }
    window.require(["vs/editor/editor.main"], () => {
      if (state.editorReady) return;
      state.editorReady = true;
      state.editor = monaco.editor.create($("#code-editor"), {
        value: state.code,
        language: "python",
        theme: "vs",
        accessibilitySupport: "on",
        minimap: { enabled: false },
        wordWrap: "on",
        lineNumbers: "on",
        automaticLayout: true,
        fontSize: 14,
        roundedSelection: true,
        scrollBeyondLastLine: false,
        tabSize: 4,
      });
      state.editor.onDidChangeModelContent(() => { state.code = state.editor.getValue(); });
      window.addEventListener("resize", () => state.editor && state.editor.layout());
      announce("Python editor ready.");
    }, error => announceError(error?.message || "Monaco Editor failed to load."));
  }

  async function runCode() {
    if (state.editor) state.code = state.editor.getValue();
    const button = $("#run-code");
    button.disabled = true;
    $("#program-output").textContent = "Running Python...";
    try {
      const result = await request("/api/run", { method: "POST", body: JSON.stringify({ code: state.code }) });
      const output = `${result.stdout || ""}${result.stderr || ""}${result.timed_out ? "\nExecution timed out." : ""}`;
      $("#program-output").textContent = output || "Program finished with no output.";
      if (result.return_code !== 0 || result.timed_out) {
        const line = result.stderr?.match(/line\s+(\d+)/i)?.[1] || "1";
        const message = result.stderr?.match(/(?:^|\n)(?:[\w.]*Error|SyntaxError):\s*([^\r\n]+)/)?.[1] || "The program did not run successfully.";
        speak(`Error detected on line ${line}. ${message}`);
        announce("Python run failed. Error details are available in Program output.");
      } else {
        announce("Python run completed.");
      }
    } catch (error) {
      $("#program-output").textContent = error.message || "Python could not run.";
      announceError(error.message || "Python could not run.");
    } finally {
      button.disabled = false;
      if (state.voiceGuideActive && state.guideState === "practice") {
        speakThen("Shall we go to the next lesson?", () => sayStatePrompt("next_lesson"));
      }
    }
  }

  async function askTutorWithHistory(question, code, lessonId) {
    const body = { question, code, lesson_id: lessonId, history: state.conversationTurns.slice(-8) };
    state.tutorRequestsPending += 1;
    try {
      const result = await request("/api/ask", { method: "POST", body: JSON.stringify(body) });
      if (result.answer) {
        state.conversationTurns.push({ question, answer: result.answer });
        state.conversationTurns = state.conversationTurns.slice(-8);
      }
      return result;
    } finally {
      state.tutorRequestsPending = Math.max(0, state.tutorRequestsPending - 1);
    }
  }

  async function askTutor(opts = {}) {
    const question = $("#tutor-question").value.trim();
    if (!question) {
      $("#tutor-question").focus();
      announce("Enter a question for the AI tutor.");
      return;
    }
    const button = $("#ask-tutor");
    button.disabled = true;
    if (liveReady() && state.geminiConfigured !== false) {
      // ONE tutor: a typed question goes into the same live conversation as spoken ones (same memory, same tools).
      $("#tutor-answer").textContent = "The tutor is answering. Listen, or read the words here.";
      try {
        if (!state.liveTutor?.active) { state.nextGreetReason = "none"; await setConversationMode(true); }
        if (state.liveTutor?.active && state.liveTutor.sendText(question)) { $("#tutor-question").value = ""; announce("Question sent to the tutor."); }
        else throw new Error("The tutor could not start. Check the Gemini key and your connection.");
      } catch (error) {
        $("#tutor-answer").textContent = error.message || "The tutor is unavailable.";
        announceError(error.message || "The tutor is unavailable.");
      } finally {
        button.disabled = false;
      }
      return;
    }
    $("#tutor-answer").textContent = "Thinking...";
    try {
      const result = await askTutorWithHistory(question, state.editor ? state.editor.getValue() : state.code, state.lesson?.id || null);
      $("#tutor-answer").textContent = result.answer || "No answer was returned.";
      $("#speak-answer").disabled = !result.answer;
      announce("Tutor answer ready.");
      if ((state.settings.auto_speak_answers || opts.fromVoice === true) && result.answer) speak(result.answer);
    } catch (error) {
      $("#tutor-answer").textContent = error.message || "The tutor is unavailable.";
      $("#speak-answer").disabled = true;
      announceError(error.message || "The tutor is unavailable.");
      if (opts.fromVoice === true) speak(error.message || "The tutor is unavailable.");
    } finally {
      button.disabled = false;
    }
  }

  function speak(text, onEnd) {
    stopSpeech();
    const speechText = cleanForSpeech(text);
    if (!speechText) { onEnd?.(); return; }
    if (!("speechSynthesis" in window)) {
      announce(speechText);
      onEnd?.();
      return;
    }
    const generation = ++state.speechGeneration;
    const voice = state.voices.find(item => item.voiceURI === state.voiceURI) || choosePreferredVoice();
    state.speaking = true;
    const utterance = new SpeechSynthesisUtterance(speechText);
    utterance.lang = voice?.lang || state.settings.voice_language || "en-IN";
    utterance.voice = voice || null;
    utterance.rate = Number(state.settings.speech_rate || 0.95);
    announce(speechText);
    const finish = () => {
      if (generation !== state.speechGeneration) return;
      state.speaking = false;
      state.lastSpeechEndedAt = Date.now();
      onEnd?.();
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    window.speechSynthesis.speak(utterance);
  }

  function cleanForSpeech(text) {
    return String(text || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<\/?[a-z][^>]*>/gi, " ")
      .replace(/!==/g, " does not equal ")
      .replace(/===/g, " equals ")
      .replace(/==/g, " equals ")
      .replace(/!=/g, " does not equal ")
      .replace(/<=/g, " less than or equal to ")
      .replace(/>=/g, " greater than or equal to ")
      .replace(/=/g, " equals sign ")
      .replace(/</g, " less than ")
      .replace(/>/g, " greater than ")
      .replace(/\(/g, " open bracket ")
      .replace(/\)/g, " close bracket ")
      .replace(/\[/g, " open square bracket ")
      .replace(/\]/g, " close square bracket ")
      .replace(/\{/g, " open brace ")
      .replace(/\}/g, " close brace ")
      .replace(/[#*_`~>|+=<>]/g, " ")
      .replace(/[\\%^$]/g, " ")
      .replace(/\//g, " ")
      .replace(/^\s*[-+]\s+/gm, "")
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u2500-\u257F]/gu, " ")
      .replace(/\s*→\s*/g, ", ")
      .replace(/&/g, " and ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function splitSpeechSentences(text) {
    const cleaned = cleanForSpeech(text);
    return cleaned.split(/(?<=[.!?])\s+/).map(sentence => sentence.trim()).filter(Boolean);
  }

  function stopSpeech() {
    state.speechGeneration += 1;
    state.speaking = false;
    if ("speechSynthesis" in window) {
      const hadSpeech = window.speechSynthesis.speaking || window.speechSynthesis.pending;
      window.speechSynthesis.cancel();
      if (hadSpeech) state.lastSpeechEndedAt = Date.now();
    }
  }

  function stopSpeechAndResumeConversation() {
    stopSpeech();
    if (state.conversationMode) {
      stopConversationMode();
      announce("Gemini Live conversation stopped.");
    }
  }

  function speakThen(text, next) {
    state.lastChunk = cleanForSpeech(text);
    speak(state.lastChunk, next);
  }

  function sayStatePrompt(name) {
    state.guideState = name;
    const prompt = VOICE_STATES[name]?.prompt;
    if (!prompt) return;
    if (!recognitionAvailable()) showFallbackChoices();
    else speakThen(prompt);
  }

  function startVoiceGuide() {
    if (state.conversationMode) stopConversationMode();
    if (!state.voiceGuideEnabled) {
      state.voiceGuideEnabled = true;
      $("#voice-guide-enabled").checked = true;
      localStorage.setItem("voice_guide_enabled", "true");
    }
    stopListening();
    state.voiceGuideActive = true;
    $("#voice-guide-start").textContent = "Exit voice guide";
    const greeting = "Hello, this is the Code Learning Platform. What would you like to learn today? Hold the Space bar and speak.";
    state.guideState = "greeting";
    speakThen(greeting, () => {
      if (!state.voiceGuideActive) return;
      state.guideState = "awaiting_topic";
      if (!recognitionAvailable()) showFallbackChoices();
    });
  }

  function exitVoiceGuide() {
    state.voiceGuideActive = false;
    state.guideState = "greeting";
    clearStepSilencePrompt();
    stopListening();
    stopSpeech();
    state.fallbackChoices = [];
    $("#voice-guide-start").textContent = "Press Space to begin voice guide";
    announce("Voice guide exited.");
  }

  function recognitionAvailable() { return Boolean((window.SpeechRecognition || window.webkitSpeechRecognition) && !navigator.brave); }

  function withSecureContextGuidance(message) {
    if (["http://127.0.0.1:8000", "http://localhost:8000"].includes(location.origin) || message.includes("Speech and microphone need a secure context.")) return message;
    return `${message} Speech and microphone need a secure context. Open the app at http://127.0.0.1:8000 or http://localhost:8000; plain-HTTP LAN addresses will not work.`;
  }

  function recognitionFailureReason(code = state.lastRecognitionCode) {
    let message;
    if (!recognitionAvailable()) message = "This browser does not support speech recognition. Open the app in Google Chrome or Edge.";
    else if (code === "network") message = "Chrome could not reach its speech service. Check your internet or turn off VPN.";
    else if (code === "not-allowed" || code === "service-not-allowed") message = "Microphone is blocked. Allow it for this site in the address bar lock icon.";
    else if (code === "audio-capture") message = "No microphone found.";
    else message = "Speech recognition is unavailable. Try again or use the numbered-key fallback.";
    return withSecureContextGuidance(message);
  }

  function toggleConversationMode() { setConversationMode(!state.conversationMode); }

  async function setConversationMode(enabled) {
    if (!enabled) {
      stopConversationMode();
      announce("Hands-free conversation mode is off.");
      $("#connection-status").textContent = state.geminiConfigured ? "Gemini Live ready" : "Gemini Live needs key";
      return;
    }
    if (state.conversationMode && state.liveTutor?.active) return;
    if (state.geminiConfigured === false) {
      state.conversationMode = false;
      localStorage.setItem("conversation_mode", "false");
      $("#conversation-mode-enabled").checked = false;
      $("#voice-command").textContent = "Start live tutor";
      const message = "Gemini Live is not configured. Add GEMINI_API_KEY to the backend .env and restart the server.";
      announceError(message);
      announce(message);
      return;
    }
    state.conversationMode = true;
    localStorage.setItem("conversation_mode", "true");
    $("#conversation-mode-enabled").checked = true;
    $("#voice-command").textContent = "Stop live tutor";
    if (!window.CodeLearnGeminiLive) {
      state.conversationMode = false;
      $("#conversation-mode-enabled").checked = false;
      $("#voice-command").textContent = "Start live tutor";
      localStorage.setItem("conversation_mode", "false");
      announceError("Gemini Live audio could not load. Refresh the page and try again.");
      return;
    }
    state.pushToTalk ??= localStorage.getItem("push_to_talk") !== "false";
    const tutor = new window.CodeLearnGeminiLive({
      token: state.token,
      voice: state.liveVoice,
      pushToTalk: state.pushToTalk,
      greetReason: (() => { const reason = state.nextGreetReason || "start"; state.nextGreetReason = null; return reason; })(),
      responseTimeoutMs: Number(localStorage.getItem("tutor_timeout_ms")) || undefined,
      onStall: () => {
        const message = "The tutor did not answer in time. Hold Space and ask again.";
        $("#tutor-answer").textContent = message;
        announceError(message);
      },
      language: state.settings.voice_language || "en-IN",
      onVoiceState: handleVoiceState,
      codingContext: {
        lesson: state.lesson ? `${state.lesson.title}. ${state.lesson.summary || ""} ${state.lesson.content || ""}` : "",
        code: state.editor ? state.editor.getValue() : state.lesson?.code || state.code,
      },
      onStatus: message => {
        announce(message);
        $("#connection-status").textContent = message;
      },
      onTranscript: (speaker, text, transcript) => {
        if (speaker === "user") {
          if (state.codeProposal) state.codeProposal.heard += ` ${text}`;
          captionLearner(transcript);
          $("#tutor-question").value = transcript;
        } else if (speaker === "tutor") {
          $("#tutor-answer").textContent = transcript;
        }
      },
      onAction: executeVoiceAction,
      onError: message => {
        if (state.liveTutor !== tutor) return;
        state.liveTutor = null;
        state.conversationMode = false;
        localStorage.setItem("conversation_mode", "false");
        $("#conversation-mode-enabled").checked = false;
        $("#voice-command").textContent = "Start live tutor";
        announceError(message);
        announce(message);
        $("#connection-status").textContent = "Gemini Live unavailable";
        if (message.includes("session has expired")) {
          state.token = null;
          sessionStorage.removeItem("access_token");
          showAuth(message);
        }
      },
    });
    state.liveTutor = tutor;
    $("#tutor-answer").textContent = "Waiting for your first question.";
    try {
      await tutor.start();
    } catch (error) {
      if (state.liveTutor !== tutor) return;
      state.liveTutor = null;
      state.conversationMode = false;
      localStorage.setItem("conversation_mode", "false");
      $("#conversation-mode-enabled").checked = false;
      $("#voice-command").textContent = "Start live tutor";
      announceError(error.message || "Gemini Live could not start.");
      announce(error.message || "Gemini Live could not start.");
      $("#connection-status").textContent = "Gemini Live unavailable";
    }
  }

  function startHeartbeat() {
    if (state.heartbeatTimer) return;
    const period = Number(localStorage.getItem("heartbeat_ms")) || 30000;
    state.heartbeatTimer = window.setInterval(() => {
      if (document.hidden || !state.token) return;
      request("/api/memory/heartbeat", { method: "POST", body: JSON.stringify({ topic: state.page === "lesson" ? state.lesson?.id || null : null }) }).catch(() => {});
    }, period);
  }

  function signOut() {
    stopTalking();
    state.facePresence?.stop();
    state.liveTutor?.stop();
    if (state.heartbeatTimer) window.clearInterval(state.heartbeatTimer);
    sessionStorage.removeItem("access_token");
    sessionStorage.setItem("face_signed_out", "1"); // face sign-in waits a few seconds after a deliberate sign-out
    window.speechSynthesis?.cancel();
    window.location.reload();
  }

  async function changePassword(event) {
    event.preventDefault();
    const status = $("#password-status");
    try {
      await request("/api/me/password", { method: "PUT", body: JSON.stringify({ current_password: $("#current-password").value, new_password: $("#new-password").value }) });
      $("#current-password").value = "";
      $("#new-password").value = "";
      status.textContent = "Password changed.";
      announce("Password changed.");
    } catch (failure) {
      status.textContent = failure.message || "The password could not be changed.";
      announceError(status.textContent);
    }
  }

  // ---------- optional face-PRESENCE detection (never identifies anyone; nothing is stored or sent) ----------
  const FACE_CONSENT = "CodeLearn can use your camera only to notice that you are sitting at the computer, so the tutor can greet you. It does not recognise or identify you, and nothing is recorded, saved or sent anywhere. Do you want to turn this on?";
  const faceSay = message => { $$("[data-face-status]").forEach(node => { node.textContent = message; }); };

  function syncFaceControls() {
    const authFace = $("#auth-face"); // no longer on the sign-in page (face sign-in replaced it)
    if (authFace) authFace.checked = Boolean(state.faceEnabled);
    $("#face-presence").checked = Boolean(state.faceEnabled);
  }

  function setFaceEnabled(on) {
    state.faceEnabled = on;
    localStorage.setItem("face_presence", on ? "on" : "off");
    if (!on) { state.facePresence?.stop(); faceSay("Camera detection is off. Tap Space to start the tutor."); announce("Camera detection is off."); }
    syncFaceControls();
  }

  async function onFaceToggle(event) {
    if (!event.target.checked) { setFaceEnabled(false); return; }
    if (!window.confirm(FACE_CONSENT)) { event.target.checked = false; announce("Camera detection stays off."); return; }
    localStorage.setItem("face_consent", "yes");
    setFaceEnabled(true);
    startFaceDetection();
  }

  function startFaceDetection() {
    if (!state.faceEnabled || state.faceGreeted || state.facePresence?.active) return;
    if (!window.CodeLearnFace?.supported()) { faceSay("This browser cannot use the camera. Tap Space to start the tutor instead."); return; }
    state.facePresence = new window.CodeLearnFace.FacePresence({
      timeoutMs: Number(localStorage.getItem("face_timeout_ms")) || 30000,
      onStatus: faceSay,
      onFace: () => { faceSay("I can see you."); onFaceDetected(); },
      onNoFace: () => { faceSay("I could not see you, so the camera is off. Tap Space to start the tutor."); announce("I could not see you. Tap Space to start the tutor."); },
      onError: kind => {
        const messages = { denied: "Camera permission was denied, so the camera stays off. Tap Space to start the tutor, then hold Space and talk.", "no-camera": "No camera was found. Tap Space to start the tutor.", failed: "The camera could not be used. Tap Space to start the tutor." };
        faceSay(messages[kind] || messages.failed);
        announceError(messages[kind] || messages.failed);
      },
    });
    state.facePresence.start();
  }

  function onFaceDetected() {
    state.faceSeen = true;
    if (authVisible()) { speakWhenAllowed("Hello! Please sign in. Hold Space and say your email address, or use your passkey."); return; } // greeting after sign-in
    greetFromFace();
  }

  // Browsers only allow speech after a key press or click; if that has not happened yet, wait for the very first one.
  function speakWhenAllowed(text, then) {
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      faceSay("I can see you. Press any key and I will greet you.");
      const run = () => { document.removeEventListener("keydown", run, true); document.removeEventListener("pointerdown", run, true); speakBrowser(text); then?.(); };
      document.addEventListener("keydown", run, true);
      document.addEventListener("pointerdown", run, true);
      return;
    }
    speakBrowser(text);
    then?.();
  }

  function greetFromFace() {
    if (state.faceGreeted) return; // once per session, however often the face leaves and returns
    state.faceGreeted = true;
    const hint = (state.pushToTalk ??= localStorage.getItem("push_to_talk") !== "false") ? " Hold the space bar and tell me." : "";
    speakWhenAllowed(`Hello! What would you like to learn today?${hint}`, () => {
      if (liveReady() && state.geminiConfigured !== false) { state.nextGreetReason = "face_done"; setConversationMode(true); }
    });
  }

  function handleVoiceState(next) {
    const labels = { idle: "Tutor idle", ready: state.pushToTalk ? "Ready. Hold Space to talk" : "Ready. Listening", listening: "Listening", processing: "Thinking", speaking: "Speaking", interrupted: "Interrupted", paused: "Paused", error: "Voice error" };
    $("#connection-status").textContent = labels[next] || next;
    $("#live-status").dataset.voiceState = next;
    if (next === "processing") beep(false);
  }

  // Allowlisted actions the Gemini tutor can request. Each one verifies the real result before reporting success.
  function allLessonEntries() { return state.courses.flatMap(course => (course.lessons || []).map(lesson => ({ course, lesson }))); }

  async function executeVoiceAction(name, args = {}) {
    const pageNames = { dashboard: "dashboard", courses: "course list", workspace: "code editor", settings: "settings" };
    switch (name) {
      case "open_page": {
        const page = String(args.page || "");
        if (!Object.hasOwn(pageNames, page)) return { ok: false, message: "That page does not exist." };
        setPage(page);
        if (page === "workspace" && state.editor) state.editor.focus();
        return state.page === page ? { ok: true, message: `The ${pageNames[page]} page is now open.` } : { ok: false, message: "The page did not open." };
      }
      case "get_page_info": {
        const view = document.querySelector("[data-view]:not([hidden])");
        const names = { dashboard: "dashboard", courses: "course list", course: "chapter page", lesson: "lesson page", workspace: "code editor", settings: "settings", teacher: "teacher page" };
        const visible = (view?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 1200);
        return { ok: true, message: `Page: ${names[state.page] || state.page}. Heading: ${view?.querySelector("h1")?.textContent?.trim() || "none"}. ${state.lesson ? `Current lesson: ${state.lesson.title}.` : "No lesson is open."} Visible text: ${visible}` };
      }
      case "open_chapter": {
        const course = state.courses.find(item => item.id === args.chapter_id);
        if (!course) return { ok: false, message: "That chapter is not in your curriculum." };
        state.course = course;
        renderCourseDetail(course);
        return state.page === "course" ? { ok: true, message: `Opened the chapter ${course.title}. Lessons: ${(course.lessons || []).map(item => item.title).join(", ")}.` } : { ok: false, message: "The chapter did not open." };
      }
      case "next_chapter":
      case "previous_chapter": {
        const index = state.courses.findIndex(item => item.id === state.course?.id);
        if (index < 0) return { ok: false, message: "No chapter is open yet. Open a lesson or chapter first." };
        const target = state.courses[index + (name === "next_chapter" ? 1 : -1)];
        if (!target) return { ok: false, message: name === "next_chapter" ? "This is the last chapter." : "This is the first chapter." };
        if (!target.lessons?.length) return { ok: false, message: "That chapter has no lessons yet." };
        await openLesson(target, target.lessons[0].id);
        return state.lesson?.id === target.lessons[0].id && state.page === "lesson" ? { ok: true, message: `Opened the chapter ${target.title}, starting with the lesson ${state.lesson.title}.` } : { ok: false, message: "The chapter could not be opened." };
      }
      case "open_exercise": {
        const exercise = await request(`/api/exercises/${Number(args.exercise_id) || 0}`);
        const entry = allLessonEntries().find(item => item.lesson.id === exercise.lesson_id);
        if (!entry) return { ok: false, message: "That exercise's lesson is not in your curriculum." };
        await openLesson(entry.course, exercise.lesson_id);
        if (state.lesson?.id !== exercise.lesson_id) return { ok: false, message: "The exercise could not be opened." };
        state.currentExercise = exercise;
        $("#lesson-task").textContent = `Exercise ${exercise.id}: ${exercise.question}`;
        return { ok: true, message: `Exercise ${exercise.id} (${exercise.difficulty}) in the lesson ${exercise.lesson_title}: ${exercise.question}` };
      }
      case "set_camera_detection": {
        if (args.enabled === true && localStorage.getItem("face_consent") !== "yes") return { ok: false, message: "The student has to turn camera detection on themselves in Settings or on the sign-in page, because it needs their explicit permission." };
        setFaceEnabled(args.enabled === true);
        return { ok: true, message: args.enabled === true ? "Camera detection is on." : "Camera detection is off and the camera is released." };
      }
      case "open_lesson":
      case "previous_lesson":
      case "next_lesson": {
        const entries = allLessonEntries();
        let entry;
        if (name === "open_lesson") entry = entries.find(item => item.lesson.id === args.lesson_id);
        else {
          const index = entries.findIndex(item => item.lesson.id === state.lesson?.id);
          if (index < 0) return { ok: false, message: "No lesson is open yet, so there is no next or previous lesson." };
          entry = entries[index + (name === "previous_lesson" ? -1 : 1)];
          if (!entry) return { ok: false, message: name === "previous_lesson" ? "This is the first lesson in the curriculum." : "This is the last lesson in the curriculum." };
        }
        if (!entry) return { ok: false, message: "That lesson is not in your curriculum." };
        await openLesson(entry.course, entry.lesson.id);
        return state.lesson?.id === entry.lesson.id && state.page === "lesson"
          ? { ok: true, message: `Opened the lesson ${state.lesson.title}. ${state.lesson.summary || ""}` }
          : { ok: false, message: "The lesson could not be opened." };
      }
      case "go_back": {
        const previous = state.pageHistory?.pop();
        if (!previous) return { ok: false, message: "There is no earlier page to go back to." };
        state.navigatingBack = true;
        try { setPage(previous); } finally { state.navigatingBack = false; }
        return state.page === previous ? { ok: true, message: `Went back to the ${previous} page.` } : { ok: false, message: "Could not go back." };
      }
      case "get_current_lesson":
        return state.lesson ? { ok: true, message: `Current lesson: ${state.lesson.title}. ${state.lesson.summary || ""} Practice task: ${state.lesson.task || "none"}` } : { ok: false, message: "No lesson is open." };
      case "read_code": {
        const code = state.editor ? state.editor.getValue() : (state.page === "workspace" ? state.code : "");
        if (!code.trim()) return { ok: false, message: "The code editor is empty or not open." };
        return { ok: true, message: code.split("\n").map((text, index) => `Line ${index + 1}: ${text}`).join("\n").slice(0, 3000) };
      }
      case "run_code": {
        if (state.page !== "workspace") setPage("workspace");
        const code = state.editor ? state.editor.getValue() : state.code;
        if (!code.trim()) return { ok: false, message: "There is no code to run." };
        state.code = code;
        const result = await request("/api/run", { method: "POST", body: JSON.stringify({ code }) });
        const output = `${result.stdout || ""}${result.stderr || ""}${result.timed_out ? "\nExecution timed out." : ""}`;
        $("#program-output").textContent = output || "Program finished with no output.";
        return { ok: result.return_code === 0 && !result.timed_out, message: (output || "The program ran with no output.").slice(0, 1500) };
      }
      case "propose_code": {
        const code = String(args.code ?? "").replace(/\r/g, "").slice(0, 2000);
        const line = args.replace_line == null ? null : Number(args.replace_line);
        if (!code.trim() && line == null) return { ok: false, message: "There is no code to propose." };
        if (line != null && (!Number.isInteger(line) || line < 1)) return { ok: false, message: "That line number is not valid." };
        state.codeProposal = { code, line, heard: "" };
        if (line == null) return { ok: true, message: `Proposed code, NOT inserted yet:\n${code}\nRead it to the student with punctuation spoken in words, then ask whether to insert it.` };
        return { ok: true, message: code ? `Proposed replacement for line ${line}, NOT applied yet:\n${code}\nAsk the student to confirm.` : `Proposed deleting line ${line}, NOT applied yet. Ask the student to confirm.` };
      }
      case "insert_proposed_code": {
        const proposal = state.codeProposal;
        if (!proposal) return { ok: false, message: "There is no proposed code. Propose it first." };
        const heard = proposal.heard || "";
        if (!AFFIRMATIVE.test(heard) || NEGATIVE.test(heard)) return { ok: false, message: "The student has not clearly confirmed yet. Ask them to say yes out loud, then try again." };
        if (state.page !== "workspace") setPage("workspace");
        const editor = state.editor;
        if (!editor) return { ok: false, message: "The code editor is still loading. Try again in a moment." };
        const model = editor.getModel();
        const count = model.getLineCount();
        editor.pushUndoStop();
        if (proposal.line != null) {
          if (proposal.line > count) return { ok: false, message: `The editor only has ${count} lines.` };
          const lastColumn = model.getLineMaxColumn(proposal.line);
          if (proposal.code) editor.executeEdits("voice-dictation", [{ range: { startLineNumber: proposal.line, startColumn: 1, endLineNumber: proposal.line, endColumn: lastColumn }, text: proposal.code }]);
          else {
            const range = proposal.line < count
              ? { startLineNumber: proposal.line, startColumn: 1, endLineNumber: proposal.line + 1, endColumn: 1 }
              : { startLineNumber: Math.max(1, proposal.line - 1), startColumn: proposal.line > 1 ? model.getLineMaxColumn(proposal.line - 1) : 1, endLineNumber: proposal.line, endColumn: lastColumn };
            editor.executeEdits("voice-dictation", [{ range, text: "" }]);
          }
        } else {
          const position = editor.getPosition() || { lineNumber: count, column: 1 };
          const column = model.getLineMaxColumn(position.lineNumber);
          const text = model.getLineContent(position.lineNumber).trim() ? `\n${proposal.code}` : proposal.code;
          editor.executeEdits("voice-dictation", [{ range: { startLineNumber: position.lineNumber, startColumn: column, endLineNumber: position.lineNumber, endColumn: column }, text }]);
        }
        editor.pushUndoStop();
        state.code = editor.getValue();
        state.codeProposal = null;
        editor.focus();
        return { ok: true, message: `Done. The editor now has ${editor.getModel().getLineCount()} lines.` };
      }
      case "cancel_proposed_code":
        state.codeProposal = null;
        return { ok: true, message: "The proposed code was discarded and nothing was changed." };
      case "undo_last_edit": {
        if (!state.editor) return { ok: false, message: "The code editor is not open." };
        state.editor.trigger("voice", "undo", null);
        state.code = state.editor.getValue();
        return { ok: true, message: "The last edit was undone." };
      }
      case "go_to_line": {
        const line = Number(args.line);
        if (state.page !== "workspace") setPage("workspace");
        if (!state.editor) return { ok: false, message: "The code editor is still loading." };
        const total = state.editor.getModel().getLineCount();
        if (!Number.isInteger(line) || line < 1 || line > total) return { ok: false, message: `Choose a line from 1 to ${total}.` };
        state.editor.setPosition({ lineNumber: line, column: 1 });
        state.editor.revealLineInCenter(line);
        state.editor.focus();
        return { ok: true, message: `Line ${line} of ${total}: ${state.editor.getModel().getLineContent(line) || "(empty line)"}` };
      }
      case "read_lines": {
        if (!state.editor) return { ok: false, message: "The code editor is not open." };
        const total = state.editor.getModel().getLineCount();
        const start = Math.max(1, Number(args.start) || 1);
        const end = Math.min(total, Math.min(start + 14, Number(args.end) || start));
        if (start > total) return { ok: false, message: `The editor only has ${total} lines.` };
        const lines = [];
        for (let index = start; index <= end; index += 1) lines.push(`Line ${index}: ${state.editor.getModel().getLineContent(index) || "(empty line)"}`);
        return { ok: true, message: lines.join("\n") };
      }
      default:
        return { ok: false, message: "That action is not allowed." };
    }
  }

  const AFFIRMATIVE = /\b(yes|yeah|yep|yup|ok|okay|sure|correct|confirm|confirmed|insert it|go ahead|do it|please do|haan|ji|theek hai)\b/i;
  const NEGATIVE = /\b(no|nope|don't|do not|cancel|wait|stop|not yet)\b/i;

  function stopConversationMode() {
    state.conversationMode = false;
    localStorage.setItem("conversation_mode", "false");
    $("#conversation-mode-enabled").checked = false;
    $("#voice-command").textContent = "Start live tutor";
    const tutor = state.liveTutor;
    state.liveTutor = null;
    tutor?.stop();
  }

  function beep(rising) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    try {
      const context = new AudioContextClass();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const start = context.currentTime;
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(rising ? 520 : 880, start);
      oscillator.frequency.linearRampToValueAtTime(rising ? 880 : 520, start + 0.12);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.035, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.14);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.15);
      oscillator.onended = () => context.close();
    } catch { /* Audio feedback is optional when browser audio is unavailable. */ }
  }

  function stopListening() {
    if (state.listenDelayTimer) window.clearTimeout(state.listenDelayTimer);
    state.listenDelayTimer = null;
    if (state.recognition) {
      const active = state.recognition;
      state.recognition = null;
      try { active.abort(); } catch { /* Recognition may already have stopped. */ }
    }
    state.listening = false;
  }

  function beginListening() {
    if (state.listening || !state.voiceGuideActive || !state.spaceDown || !state.spaceLongPress) return;
    if (state.speaking) stopSpeech();
    const cooldown = Math.max(0, 250 - (Date.now() - state.lastSpeechEndedAt));
    if (cooldown > 0) {
      if (state.listenDelayTimer) window.clearTimeout(state.listenDelayTimer);
      state.listenDelayTimer = window.setTimeout(() => {
        state.listenDelayTimer = null;
        beginListening();
      }, cooldown);
      return;
    }
    if (!recognitionAvailable()) {
      showFallbackChoices();
      return;
    }
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const recognition = new Recognition();
    let finalTranscriptReceived = false;
    let transcriptDelivered = false;
    state.recognition = recognition;
    state.listening = true;
    state.recognitionResult = "";
    state.recognitionHandled = false;
    state.recognitionAttempt += 1;
    const attempt = state.recognitionAttempt;
    logRecognition("attempt", "(waiting for speech)");
    recognition.lang = state.settings.voice_language || "en-IN";
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => {
      logRecognition("start");
      if (state.recognition !== recognition) {
        logRecognition("ignored stale start", "(none)");
        return;
      }
      if (!state.spaceDown || !state.spaceLongPress) {
        state.listening = false;
        state.recognition = null;
        try { recognition.stop(); } catch { /* The hold ended before recognition started. */ }
        return;
      }
      beep(true);
      state.listening = true;
      announce("Listening. Release Space when you are finished speaking.");
    };
    recognition.onresult = event => {
      if (state.recognition !== recognition || transcriptDelivered) {
        logRecognition("ignored stale result", state.recognitionResult);
        return;
      }
      let transcript = "";
      let hasFinalResult = false;
      for (let index = 0; index < event.results.length; index += 1) {
        const result = event.results[index];
        transcript += `${result[0]?.transcript || ""} `;
        if (result.isFinal) hasFinalResult = true;
      }
      transcript = transcript.trim();
      state.recognitionResult = transcript;
      if (hasFinalResult && transcript) finalTranscriptReceived = true;
      logRecognition(hasFinalResult ? "final result" : "interim result", transcript || "(empty result)");
      if (!transcript) return;
      if (hasFinalResult) deliverTranscript(transcript);
    };
    recognition.onerror = event => {
      const code = event.error || "unknown";
      logRecognition(`error ${code}`, state.recognitionResult || "(none)");
      if (finalTranscriptReceived || transcriptDelivered || state.recognition !== recognition) {
        logRecognition(`ignored error ${code} after final transcript`, state.recognitionResult || "(none)");
        return;
      }
      state.lastRecognitionCode = code;
      state.recognition = null;
      state.recognitionHandled = true;
      if (state.listening) beep(false);
      state.listening = false;
      if (code === "aborted") {
        return;
      }
      if (!["no-speech", "not-allowed", "service-not-allowed", "audio-capture", "network"].includes(code)) {
        return;
      }
      handleRecognitionFailure(code, attempt);
    };
    recognition.onend = () => {
      logRecognition("end", state.recognitionResult || "(none)");
      if (state.recognition !== recognition && !finalTranscriptReceived) {
        logRecognition("ignored stale end", state.recognitionResult);
        return;
      }
      if (state.listening) beep(false);
      state.listening = false;
      if (finalTranscriptReceived || transcriptDelivered) {
        logRecognition("ignored end after final transcript", state.recognitionResult);
        return;
      }
      if (state.recognition === recognition) state.recognition = null;
    };
    function deliverTranscript(transcript) {
      if (transcriptDelivered || state.recognitionAttempt !== attempt) return;
      const finalText = String(transcript || "").trim();
      if (!finalText) return;
      transcriptDelivered = true;
      finalTranscriptReceived = true;
      state.recognitionHandled = true;
      state.recognitionFailures = 0;
      state.fallbackChoices = [];
      state.recognitionResult = finalText;
      captionLearner(finalText);
      if (state.listening) beep(false);
      state.listening = false;
      if (state.recognition === recognition) {
        state.recognition = null;
        try { recognition.stop(); } catch { /* Recognition may have ended already. */ }
      }
      logRecognition("transcript delivered", finalText);
      if (state.voiceGuideActive) handleGuideInput(finalText);
      else handleEditorVoice(finalText);
    }
    try { recognition.start(); }
    catch {
      state.recognition = null;
      state.listening = false;
      state.recognitionHandled = true;
      logRecognition("error start-failed", "(none)");
      const message = recognitionFailureReason("start-failed");
      announceError(message);
      speak(message);
    }
  }

  function handleRecognitionFailure(code, attempt) {
    state.lastRecognitionCode = code;
    if (!["no-speech", "not-allowed", "service-not-allowed", "audio-capture", "network"].includes(code)) return;
    if (state.failedAttempt === attempt) return;
    state.failedAttempt = attempt;
    state.recognitionFailures += 1;
    const message = withSecureContextGuidance(code === "no-speech" ? "I heard nothing. Please try speaking again." : recognitionFailureReason(code));
    if (state.voiceGuideActive && state.recognitionFailures >= 2) {
      const choices = state.guideState === "awaiting_topic";
      speakThen(`${message} ${choices ? "I will offer numbered choices. " : "Speech recognition failed twice. Use the number keys for a choice. "}`, () => showFallbackChoices());
    } else speakThen(message);
  }

  function stopPushToTalk() {
    if (state.listenDelayTimer) window.clearTimeout(state.listenDelayTimer);
    state.listenDelayTimer = null;
    if (!state.listening || !state.recognition) return;
    beep(false);
    state.listening = false;
    try { state.recognition.stop(); }
    catch { state.listening = false; state.recognition = null; }
  }

  function flattenedLessons() {
    return state.courses.flatMap(course => (course.lessons || []).map((lesson, index) => ({ course, lesson, index })));
  }

  function showFallbackChoices(retry = false) {
    const reason = recognitionFailureReason();
    const lessons = flattenedLessons();
    const spokenChoices = {
      awaiting_topic: lessons.slice(0, 9).map((entry, index) => `Press ${index + 1} for chapter ${index + 1}, ${entry.lesson.title}.`),
      confirm_start: ["Press 1 for yes.", "Press 2 for no."],
      check_understanding: ["Press 1 for yes.", "Press 2 for no.", "Press 3 to repeat."],
      teaching: ["Press 1 to continue.", "Press 2 to repeat.", "Press 3 for a simpler explanation."],
      practice: ["Press 1 to open the editor.", "Press 2 to skip the editor and continue."],
      next_lesson: ["Press 1 for yes.", "Press 2 for no."],
      question_return: ["Press 1 to go back to the lesson.", "Press 2 to finish here."],
    };
    if (state.guideState === "awaiting_topic") state.fallbackChoices = lessons.slice(0, 9).map(entry => ({ lessonId: entry.lesson.id, courseId: entry.course.id }));
    else state.fallbackChoices = spokenChoices[state.guideState] || [];
    announce(reason);
    if (state.fallbackChoices.length) speakThen(`${retry ? "Sorry, I did not catch that. " : ""}${reason} ${VOICE_STATES[state.guideState]?.prompt || "Choose an option."} ${(spokenChoices[state.guideState] || []).join(" ")}`, () => announce(reason));
  }

  function handleFallbackNumber(number) {
    if (!state.voiceGuideActive || !state.fallbackChoices.length) return false;
    const choice = state.fallbackChoices[number - 1];
    if (!choice) return false;
    if (state.guideState === "awaiting_topic") {
      const entry = flattenedLessons().find(item => item.lesson.id === choice.lessonId);
      state.fallbackChoices = [];
      if (entry) openGuideLesson(entry);
      return true;
    }
    const commands = { confirm_start: ["yes", "no"], check_understanding: ["yes", "no", "repeat"], teaching: ["continue", "repeat", "no"], practice: ["yes", "no"], next_lesson: ["yes", "no"], question_return: ["yes", "no"] }[state.guideState] || [];
    if (commands[number - 1]) {
      state.fallbackChoices = [];
      handleGuideInput(commands[number - 1]);
      return true;
    }
    return false;
  }

  function normalizeSpeech(text) {
    const numberWords = { one: "1", first: "1", two: "2", second: "2", three: "3", third: "3", four: "4", fourth: "4", five: "5", fifth: "5", six: "6", sixth: "6", seven: "7", seventh: "7", eight: "8", eighth: "8", nine: "9", ninth: "9", ten: "10", tenth: "10" };
    return String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim().split(" ").map(word => numberWords[word] || word).join(" ");
  }

  function accepts(answer, text) {
    if (!VOICE_STATES[state.guideState]?.accepted.includes(answer)) return false;
    const aliases = { yes: /^(yes|yeah|yep|sure|start|begin|understood|open it)\b/, no: /^(no|nope|not now|later|skip|not really|did not understand|stop here)\b/, repeat: /^(repeat|say that again)\b/ };
    return aliases[answer]?.test(text) || false;
  }

  function matchLesson(text) {
    const normalized = normalizeSpeech(text);
    const entries = flattenedLessons();
    if (/continue where i left off|continue|where did i leave off/.test(normalized)) {
      const remembered = entries.find(entry => entry.lesson.id === state.lastLessonId);
      return remembered && !remembered.lesson.completed ? remembered : entries.find(entry => !entry.lesson.completed) || remembered || entries[0];
    }
    const course = state.courses.find(item => {
      const title = normalizeSpeech(item.title);
      return normalized.includes(title) || title.split(" ").some(word => word.length > 3 && normalized.includes(word));
    });
    const numberMatch = normalized.match(/(?:chapter|lesson)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)|\b(\d+)\s+(?:lesson|chapter)/);
    const numberWords = { one: 1, first: 1, two: 2, second: 2, three: 3, third: 3, four: 4, fourth: 4, five: 5, fifth: 5, six: 6, sixth: 6, seven: 7, seventh: 7, eight: 8, eighth: 8, nine: 9, ninth: 9, ten: 10, tenth: 10 };
    if (numberMatch) {
      const number = Number(numberMatch[1] || numberMatch[2]) || numberWords[numberMatch[1]] || numberWords[numberMatch[2]];
      if (course) {
        const index = entries.findIndex(entry => entry.course.id === course.id);
        return entries.slice(index).filter(entry => entry.course.id === course.id)[number - 1] || null;
      }
      return entries[number - 1] || null;
    }
    const words = normalized.split(" ").filter(word => word.length > 2 && !["lesson", "chapter", "please", "learn", "about", "teach", "want", "like"].includes(word));
    const ranked = entries.map(entry => {
      const title = normalizeSpeech(entry.lesson.title);
      const summary = normalizeSpeech(`${entry.lesson.summary || ""} ${entry.course.title}`);
      const score = words.reduce((sum, word) => sum + (title.includes(word) ? 3 : summary.includes(word) ? 1 : 0), 0);
      return { ...entry, score };
    }).sort((a, b) => b.score - a.score);
    return ranked[0]?.score ? ranked[0] : null;
  }

  async function openGuideLesson(entry) {
    const index = flattenedLessons().findIndex(item => item.lesson.id === entry.lesson.id);
    try {
      await openLesson(entry.course, entry.lesson.id);
      state.lastLessonId = entry.lesson.id;
      localStorage.setItem("voice_guide_last_lesson", entry.lesson.id);
      state.course = entry.course;
      const line = `Opening chapter ${index + 1}, ${entry.lesson.title}.`;
      speakThen(line, () => sayStatePrompt("confirm_start"));
    } catch {
      recoverPrompt();
    }
  }

  function codeSymbols(line) {
    return String(line).replace(/\(/g, " open parenthesis ").replace(/\)/g, " close parenthesis ").replace(/\[/g, " open bracket ").replace(/\]/g, " close bracket ").replace(/\{/g, " open brace ").replace(/\}/g, " close brace ").replace(/=/g, " equals ").replace(/\+/g, " plus ").replace(/-/g, " minus ").replace(/\*/g, " times ").replace(/\//g, " divided by ").replace(/:/g, " colon ").replace(/,/g, " comma ").replace(/\./g, " dot ").replace(/'/g, " quote ").replace(/"/g, " quote ").replace(/#/g, " number sign ").replace(/</g, " less than ").replace(/>/g, " greater than ").replace(/_/g, " underscore ").replace(/\s+/g, " ").trim();
  }

  function splitTeachingChunks(text, limit = 140) {
    const sentences = String(text || "").split(/(?<=[.!?])\s+/).filter(Boolean);
    const chunks = [];
    let chunk = "";
    for (const sentence of sentences) {
      if (sentence.length > limit) {
        if (chunk) chunks.push(chunk), chunk = "";
        for (let offset = 0; offset < sentence.length; offset += limit) chunks.push(sentence.slice(offset, offset + limit));
      } else if (chunk && `${chunk} ${sentence}`.length > limit) {
        chunks.push(chunk);
        chunk = sentence;
      } else chunk = chunk ? `${chunk} ${sentence}` : sentence;
    }
    if (chunk) chunks.push(chunk);
    return chunks;
  }

  function variedPhrase(kind) {
    const choices = conversationalPhrases[kind] || [];
    if (!choices.length) return "";
    const previous = state.phraseLast[kind];
    const available = choices.filter(phrase => phrase !== previous);
    const phrase = available[Math.floor(Math.random() * available.length)] || choices[0];
    state.phraseLast[kind] = phrase;
    return phrase;
  }

  function firstShortSentence(text, fallback) {
    const sentence = splitSpeechSentences(text)[0] || fallback;
    const words = sentence.split(/\s+/);
    return words.length > 25 ? `${words.slice(0, 24).join(" ")}.` : sentence;
  }

  function everydayComparison() {
    const topic = `${state.lesson?.title || ""} ${state.lesson?.summary || ""}`.toLowerCase();
    if (/variable|data type/.test(topic)) return "A variable is like a labeled jar. The label helps you find what's stored inside.";
    if (/condition|decision|if statement/.test(topic)) return "A condition is like checking the weather before choosing a coat.";
    if (/loop|repeat/.test(topic)) return "A loop is like repeating a daily routine until the job is done.";
    if (/function/.test(topic)) return "A function is like a recipe you can use whenever you need the same result.";
    if (/list|collection/.test(topic)) return "A list is like a shopping list with items kept together in order.";
    if (/dictionary|key and value/.test(topic)) return "A dictionary is like a contact book: a name helps you find its number.";
    return "Think of this idea like a small everyday routine with a clear starting point and result.";
  }

  function clearStepSilencePrompt() {
    if (state.stepSilenceTimer) window.clearTimeout(state.stepSilenceTimer);
    state.stepSilenceTimer = null;
  }

  function askToContinueAfterSilence() {
    clearStepSilencePrompt();
    state.stepSilenceTimer = window.setTimeout(() => {
      state.stepSilenceTimer = null;
      if (state.voiceGuideActive && state.guideState === "teaching") speakThen("Shall I continue?");
    }, 5000);
  }

  function speakLessonStep() {
    if (!state.voiceGuideActive) return;
    if (state.lessonStepIndex >= state.lessonSteps.length) {
      state.guideState = "check_understanding";
      sayStatePrompt("check_understanding");
      return;
    }
    const step = state.lessonSteps[state.lessonStepIndex];
    state.guideState = "teaching";
    let prompt = variedPhrase("continue");
    if (!recognitionAvailable()) {
      state.fallbackChoices = ["continue", "repeat", "no"];
      prompt += " Press 1 to continue, 2 to repeat, or 3 for a simpler explanation.";
    }
    state.lastLessonChunk = step.text;
    speakThen(`${step.text} ${prompt}`, askToContinueAfterSilence);
  }

  function continueLessonSteps() {
    clearStepSilencePrompt();
    state.lessonStepIndex += 1;
    const acknowledgment = variedPhrase("acknowledge");
    speakThen(acknowledgment, speakLessonStep);
  }

  function speakSequence(chunks, index, done) {
    if (!state.voiceGuideActive) return;
    if (index >= chunks.length) { done?.(); return; }
    const chunk = chunks[index];
    state.lastChunk = chunk;
    state.lastLessonChunk = chunk;
    speakThen(chunk, () => speakSequence(chunks, index + 1, done));
  }

  function teachLesson() {
    if (!state.lesson) { recoverPrompt(); return; }
    const definition = firstShortSentence(state.lesson.summary || state.lesson.content, "This lesson introduces a useful Python idea.");
    const codeLines = String(state.lesson.code || "").split("\n").filter(line => line.trim());
    const codeSteps = codeLines.flatMap((line, index) => splitTeachingChunks(codeSymbols(line), state.talkingAmount === "short" ? 90 : 140).map((part, partIndex) => ({ text: `Line ${index + 1}${partIndex ? ", continued" : ""}. ${part}.` })));
    const explanation = firstShortSentence(state.lesson.summary || state.lesson.content, "The example shows the lesson idea in action.");
    const extraDetails = state.talkingAmount === "detailed" ? splitSpeechSentences(state.lesson.content || "").slice(1, 5).map(text => ({ text })) : [];
    state.lessonSteps = [
      { text: definition },
      { text: everydayComparison() },
      ...(codeSteps.length ? [{ text: "Here's the code example, one line at a time." }, ...codeSteps] : []),
      { text: `In plain words, this example shows how to use ${state.lesson.title.toLowerCase()}. ${explanation}` },
      ...extraDetails,
    ];
    state.lessonStepIndex = 0;
    speakLessonStep();
  }

  async function explainMoreSimply() {
    if (!state.lesson) { recoverPrompt(); return; }
    state.guideState = "teaching";
    try {
      const question = `Explain this lesson more simply and include one new short example. Lesson content: ${state.lesson.content || state.lesson.summary}`;
      const result = await askTutorWithHistory(question, state.lesson.code || "", state.lesson.id);
      const answer = result.answer || "Think of it like labeling a jar. The label tells you what information is inside.";
      state.lessonSteps = splitSpeechSentences(answer).slice(0, 2).flatMap(text => splitTeachingChunks(firstShortSentence(text, text), 140).map(part => ({ text: part })));
      state.lessonStepIndex = 0;
      speakThen(variedPhrase("reexplain"), speakLessonStep);
    } catch {
      state.lessonSteps = [{ text: everydayComparison() }, { text: firstShortSentence(state.lesson.summary, "The example shows the idea one step at a time.") }];
      state.lessonStepIndex = 0;
      speakThen(variedPhrase("reexplain"), speakLessonStep);
    }
  }

  function sayPracticeTask() {
    const task = state.lesson?.task || "Try changing the example and running it.";
    speakThen(`${variedPhrase("encourage")} ${task} Shall I open the editor so you can try it?`, () => sayStatePrompt("practice"));
  }

  function openEditorForPractice() {
    if (state.lesson) state.code = state.lesson.code || state.code;
    if (state.editor) state.editor.setValue(state.code);
    setPage("workspace");
    const focusEditor = () => {
      if (state.editor) {
        state.editor.focus();
        speakThen("The editor is open. Try the practice task. Say next lesson when you are ready.");
      } else window.setTimeout(focusEditor, 120);
    };
    focusEditor();
    state.guideState = "practice";
  }

  async function advanceLesson() {
    const currentId = state.lesson?.id;
    if (!currentId) { recoverPrompt(); return; }
    if (!state.lesson.completed) {
      try {
        await request(`/api/lessons/${encodeURIComponent(currentId)}/complete`, { method: "POST" });
        state.lesson.completed = true;
        await reloadLearningData();
      } catch (error) {
        speakThen(`I could not save the lesson as complete. ${error.message}`);
      }
    }
    const entries = flattenedLessons();
    const currentIndex = entries.findIndex(entry => entry.lesson.id === currentId);
    const next = entries[currentIndex + 1];
    if (!next) {
      state.guideState = "next_lesson";
      speakThen("You have reached the last lesson. You can repeat, go back, open the editor, or exit voice guide.");
      return;
    }
    await openGuideLesson(next);
  }

  function recoverPrompt() {
    const text = `Sorry, I did not catch that. Hold Space and try again, or say help. ${VOICE_STATES[state.guideState]?.prompt || ""}`;
    if (!recognitionAvailable()) showFallbackChoices(true);
    else speakThen(text);
  }

  function clearlyAQuestion(text) {
    const normalized = normalizeSpeech(text);
    return /\?|^(what|why|how|when|where|who|which|can|could|would|do|does|is|are|explain|tell me)\b/.test(text.trim().toLowerCase()) || /^(what|why|how|when|where|who|which|can|could|would|do|does|is|are|explain|tell me)\b/.test(normalized);
  }

  async function askGuideTutor(question) {
    state.resumeGuideState = state.guideState;
    const answerNode = $("#tutor-answer");
    try {
      const result = await askTutorWithHistory(question, state.lesson?.code || state.code, state.lesson?.id || null);
      answerNode.textContent = result.answer || "No answer was returned.";
      state.guideState = "question_return";
      speakThen(result.answer || "I couldn't form an answer this time. Could you ask me another way?");
    } catch (error) {
      state.guideState = "question_return";
      speakThen(`The tutor isn't available right now. ${error.message} Shall we go back to the lesson?`);
    }
  }

  async function handleGuideInput(rawText) {
    if (!state.voiceGuideActive) return;
    clearStepSilencePrompt();
    const text = normalizeSpeech(rawText);
    console.log("Voice guide input:", { rawText, normalizedText: text, state: state.guideState });
    captionLearner(rawText);
    const has = (pattern) => pattern.test(text);
    if (has(/\b(exit voice guide|leave voice guide|quit voice guide)\b/)) { exitVoiceGuide(); return; }
    if (has(/\b(help|what can i say|commands)\b/)) {
      speakThen("You can say repeat, slower, faster, stop, pause, continue, go back, next lesson, previous lesson, open editor, run code, read my code, help, or exit voice guide.");
      return;
    }
    if (has(/\b(slower|slow down)\b/)) { await adjustSpeechRate(-0.15); speakThen("I'll slow down a little."); return; }
    if (has(/\b(faster|speed up)\b/)) { await adjustSpeechRate(0.15); speakThen("I'll pick up the pace."); return; }
    if (has(/\b(shorter|less detail)\b/)) {
      state.talkingAmount = state.talkingAmount === "detailed" ? "normal" : "short";
      localStorage.setItem("talking_amount", state.talkingAmount);
      $("#talking-amount").value = state.talkingAmount;
      speakThen(`Got it. I'll keep it ${state.talkingAmount === "short" ? "short" : "a little shorter"}.`);
      return;
    }
    if (has(/\b(wait|pause)\b/)) { clearStepSilencePrompt(); state.stepPaused = true; speakThen("I'll pause here. Say continue when you're ready."); return; }
    if (has(/\b(repeat|say that again)\b/)) {
      if (state.lastChunk) speakThen(state.lastChunk, state.guideState === "teaching" ? askToContinueAfterSilence : undefined);
      else speakThen("I don't have an earlier explanation to repeat yet. Tell me what you'd like to learn.");
      return;
    }
    if (/\b(i don t understand|i do not understand|dont understand|not understand)\b/.test(text)) { await explainMoreSimply(); return; }
    if (state.guideState === "teaching" && /^(yes|yeah|yep|okay|ok|continue|go on|sure|got it|great|nice)\b/.test(text)) { speakThen(variedPhrase("acknowledge"), speakLessonStep); return; }
    if (state.guideState === "teaching" && /^(no|nope|not really)\b/.test(text)) { await explainMoreSimply(); return; }
    if (state.guideState === "question_return") {
      if (/^(yes|yeah|yep|okay|ok|continue|go on|sure)\b/.test(text)) {
        state.guideState = state.resumeGuideState || "teaching";
        speakThen(variedPhrase("acknowledge"), state.guideState === "teaching" ? speakLessonStep : () => sayStatePrompt(state.guideState));
        return;
      }
      if (/^(no|nope)\b/.test(text)) { state.guideState = "awaiting_topic"; speakThen("All right. We can come back whenever you're ready."); return; }
    }
    if (state.guideState === "next_lesson" && has(/\bcontinue\b/)) { await advanceLesson(); return; }
    if (state.guideState === "awaiting_topic" && has(/\bcontinue where i left off\b/)) {
      const entry = matchLesson(rawText);
      if (entry) { await openGuideLesson(entry); return; }
      await askGuideTutor(rawText);
      return;
    }
    if (has(/\b(go on|continue|resume)\b/)) {
      if (state.guideState === "teaching" && state.stepPaused) { state.stepPaused = false; speakThen(state.lastChunk, askToContinueAfterSilence); return; }
      if (state.guideState === "teaching") { speakThen(variedPhrase("acknowledge"), speakLessonStep); return; }
      if (state.guideState === "next_lesson") { await advanceLesson(); return; }
      if (state.lastChunk) speakThen(state.lastChunk); else sayStatePrompt(state.guideState);
      return;
    }
    if (has(/\b(exit|quit)\b/)) { exitVoiceGuide(); return; }
    if (has(/\b(previous lesson|go back|back one lesson)\b/)) { await navigatePreviousLesson(); return; }
    if (has(/\b(next lesson|go to the next lesson)\b/)) { await advanceLesson(); return; }
    if (has(/\b(open (?:the )?editor|open coding workspace|coding workspace)\b/)) { openEditorForPractice(); return; }
    if (has(/\b(run (?:my )?code|run python)\b/)) { setPage("workspace"); runCode(); return; }
    if (has(/\b(read (?:my )?code|read code aloud)\b/)) { readCodeAloud(); return; }
    if (state.guideState === "awaiting_topic") {
      const entry = matchLesson(rawText);
      if (entry) { await openGuideLesson(entry); return; }
      await askGuideTutor(rawText);
      return;
    }
    if (state.guideState === "confirm_start") {
      if (accepts("yes", text)) { teachLesson(); return; }
      if (accepts("no", text)) { state.guideState = "awaiting_topic"; speakThen("Okay. What would you like to learn instead? Hold Space and speak."); return; }
    } else if (state.guideState === "check_understanding") {
      if (accepts("repeat", text)) { if (state.lastLessonChunk) speakThen(state.lastLessonChunk); else teachLesson(); return; }
      if (accepts("yes", text)) { sayPracticeTask(); return; }
      if (accepts("no", text)) { await explainMoreSimply(); return; }
    } else if (state.guideState === "practice") {
      if (accepts("yes", text)) { openEditorForPractice(); return; }
      if (accepts("no", text)) { speakThen("All right. You can repeat, go back, open the editor, or stop. Shall we go to the next lesson?", () => sayStatePrompt("next_lesson")); return; }
    } else if (state.guideState === "next_lesson") {
      if (accepts("yes", text)) { await advanceLesson(); return; }
      if (accepts("no", text)) { speakThen("You can repeat this lesson, go back, open the editor, or exit voice guide."); return; }
    }
    await askGuideTutor(rawText);
  }

  async function adjustSpeechRate(delta) {
    state.settings.speech_rate = Math.max(0.5, Math.min(2, Number((Number(state.settings.speech_rate) + delta).toFixed(1))));
    $("#speech-rate").value = state.settings.speech_rate;
    $("#speech-rate-value").textContent = state.settings.speech_rate.toFixed(1);
    localStorage.setItem("speech_rate", String(state.settings.speech_rate));
    const payload = { ...state.settings };
    try { state.settings = { ...DEFAULT_SETTINGS, ...await request("/api/settings", { method: "PUT", body: JSON.stringify(payload) }) }; } catch { /* Speech speed still applies for this session. */ }
  }

  async function navigatePreviousLesson() {
    const entries = flattenedLessons();
    const index = entries.findIndex(entry => entry.lesson.id === state.lesson?.id);
    if (index > 0) await openGuideLesson(entries[index - 1]);
    else { setPage("courses"); speakThen("You are at the first lesson."); }
  }

  function readCodeAloud() {
    const code = state.editor ? state.editor.getValue() : state.lesson?.code || state.code;
    const lines = String(code || "").split("\n").filter(line => line.trim());
    if (!lines.length) { speakThen("There is no code to read yet."); return; }
    speakSequence(lines.map((line, index) => `Line ${index + 1}. ${codeSymbols(line)}.`), 0);
  }

  const VOICE_COMMAND_HELP = "You can say: read my code, explain line 3, explain this line, run code, stop, or ask any question about your code.";

  function ensureWorkspace() {
    if (state.page !== "workspace") setPage("workspace");
  }

  async function explainLine(lineNumber) {
    ensureWorkspace();
    const code = state.editor ? state.editor.getValue() : state.code;
    const number = lineNumber || state.editor?.getPosition()?.lineNumber || 1;
    const lineText = String(code || "").split("\n")[number - 1];
    if (lineText === undefined || !lineText.trim()) { speak(`Line ${number} is empty.`); return; }
    announce(`Explaining line ${number}.`);
    try {
      const question = `Explain only line ${number} of my code, which is: ${lineText.trim()}`;
      const result = await askTutorWithHistory(question, code, state.lesson?.id || null);
      $("#tutor-answer").textContent = result.answer || "No answer was returned.";
      $("#speak-answer").disabled = !result.answer;
      speak(`Line ${number}. ${result.answer || "I did not get an answer."}`);
    } catch (error) {
      announceError(error.message || "The tutor is unavailable.");
      speak(error.message || "The tutor is unavailable.");
    }
  }

  function handleEditorVoice(heard) {
    const text = normalizeSpeech(heard);
    const has = pattern => pattern.test(text);
    if (has(/\b(stop|be quiet|silence)\b/)) {
      announce("Speech stopped.");
      stopSpeechAndResumeConversation();
      return;
    }
    if (has(/\b(help|what can i say|commands)\b/)) { speak(VOICE_COMMAND_HELP); return; }
    if (has(/\b(read (my )?code|read it)\b/)) { ensureWorkspace(); readCodeAloud(); return; }
    if (has(/\b(run (my )?(code|program|python))\b/)) { ensureWorkspace(); runCode(); return; }
    const lineMatch = text.match(/\bexplain line (\d+)\b/);
    if (lineMatch) { explainLine(Number(lineMatch[1])); return; }
    if (has(/\bexplain (this|current|the current) line\b/)) { explainLine(); return; }
    ensureWorkspace();
    $("#tutor-question").value = heard;
    askTutor({ fromVoice: true });
  }

  function startVoiceCommand() { toggleConversationMode(); }

  const SHORTCUT_HELP = "Keyboard shortcuts. Control Alt V: start or stop the hands-free Gemini Live tutor. Control Alt E: go to the code editor. Control Alt R: read your code aloud. Control Alt L: explain the current line. Control Alt X, or Control Enter: run your code. Control Alt O: go to program output. Control Alt Q: go to the question box. Control Alt A: go to the tutor answer. Control Alt S, or Escape: stop speaking and close the live session. Control Alt G: voice guide. Control Alt H: hear this list again. In the editor, press Control M to let Tab move focus out.";

  function focusEditor() {
    ensureWorkspace();
    const focusNow = () => { if (state.editor) { state.editor.focus(); announce("Code editor."); return true; } return false; };
    if (!focusNow()) window.setTimeout(focusNow, 600);
  }

  function readLesson() {
    if (!state.lesson) return;
    speak(`${state.lesson.title}. ${state.lesson.summary || ""}. ${state.lesson.content || ""}. Practice task. ${state.lesson.task || ""}`);
  }

  function focusAnswer() { $("#tutor-answer").focus(); }

  const holdMs = () => Math.min(1500, Math.max(150, Number(localStorage.getItem("space_hold_ms")) || 350));
  const liveReady = () => state.geminiConfigured !== false && Boolean(window.CodeLearnGeminiLive);
  const authVisible = () => !$("#auth-view").hidden;
  const isPasswordField = target => target instanceof Element && target.matches('input[type="password"]');

  function startTalking() {
    if (!state.liveTutor?.active || state.talking) return;
    state.talking = true;
    state.liveTutor.setTalking(true);
    beep(true);
    state.talkSafetyTimer = window.setTimeout(stopTalking, 60000); // never leave the microphone recording
  }

  function stopTalking() {
    if (state.talkSafetyTimer) window.clearTimeout(state.talkSafetyTimer);
    state.talkSafetyTimer = null;
    if (!state.talking) return;
    state.talking = false;
    state.liveTutor?.setTalking(false);
    beep(false);
  }

  // Accessible alternative to holding Space: Control+Space switches the microphone on, and again off.
  function toggleLatchedTalk() {
    if (!state.liveTutor?.active) { setConversationMode(true); return; }
    if (state.talking) { stopTalking(); announce("Microphone off. Sending your message."); }
    else { startTalking(); announce("Microphone on. Press Control and Space again when you finish."); }
  }

  function cancelSpace() {
    if (state.spaceTimer) window.clearTimeout(state.spaceTimer);
    state.spaceTimer = null;
    const wasLong = state.spaceLongPress;
    state.spaceDown = false;
    state.spaceLongPress = false;
    if (state.talking && !state.latched) stopTalking();
    if (wasLong && state.listening) stopPushToTalk();
    state.authRecognition?.stop();
  }

  function removeInsertedSpace(target) {
    try {
      if (state.editor && target instanceof Element && target.closest(".monaco-editor")) {
        const model = state.editor.getModel();
        const position = state.editor.getPosition();
        if (model && position && position.column > 1 && model.getLineContent(position.lineNumber)[position.column - 2] === " ") state.editor.trigger("space-ptt", "deleteLeft", null);
      } else if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        const end = target.selectionStart;
        if (end > 0 && target.value[end - 1] === " ") {
          target.setRangeText("", end - 1, end, "end");
          target.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    } catch { /* best effort */ }
  }

  function speakBrowser(text) {
    if (!("speechSynthesis" in window)) { announce(text); return; }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = state.settings?.voice_language || "en-IN";
    utterance.rate = Number(state.settings?.speech_rate) || 0.95;
    window.speechSynthesis.speak(utterance);
  }

  // Voice-guided sign-in: Space speaks the instructions, holding Space dictates the email. The password is never spoken or dictated.
  function authSpaceTap() {
    speakBrowser("Sign in page. Face sign-in is running: just look at the camera and listen to my instructions. Teachers and helpers can open Other ways to sign in below. There, hold Space and say your email address to fill it in, press Tab to reach the password field and type it, then press Enter. I will never read your password aloud.");
  }

  function authDictateEmail() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) { announceError("Speech recognition needs Chrome or Edge. Type your email instead."); return; }
    const recognition = new Recognition();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.onresult = event => {
      const raw = (event.results?.[0]?.[0]?.transcript || "").toLowerCase();
      const email = raw.replace(/\bat the rate( of)?\b/g, "@").replace(/\bat\b/g, "@").replace(/\b(dot|period)\b/g, ".").replace(/\bunderscore\b/g, "_").replace(/\b(dash|hyphen)\b/g, "-").replace(/\s+/g, "");
      $("#auth-email").value = email;
      speakBrowser(`Email entered: ${email.split("").map(ch => ({ "@": "at", ".": "dot", "_": "underscore", "-": "dash" }[ch] || ch)).join(" ")}. Hold Space and say it again to change it, or press Tab to type your password.`);
    };
    recognition.onerror = () => announceError("I could not hear that. Hold Space and try again.");
    state.authRecognition = recognition;
    try { recognition.start(); } catch { /* already running */ }
  }

  function spaceTapAction() {
    const tutor = state.liveTutor;
    if (tutor?.active) { if (!state.spaceInterrupted) tutor.nudge(); return; }
    if (liveReady()) { setConversationMode(true); return; }
    if (!state.voiceGuideActive) startVoiceGuide();
  }

  function handleKeyboard(event) {
    if (event.code !== "Space" || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && !authVisible()) toggleLatchedTalk();
      return;
    }
    if (isPasswordField(event.target) || (!authVisible() && !state.voiceGuideEnabled)) return;
    const inText = isTextEntry(event.target);
    if (event.repeat) {
      if (state.spaceDown) { event.preventDefault(); event.stopPropagation(); } // a long press must not type repeated spaces
      return;
    }
    if (state.spaceDown) return;
    state.spaceDown = true;
    state.spaceLongPress = false;
    state.spaceInText = inText;
    state.spaceTarget = event.target;
    if (!inText) event.preventDefault();
    const tutor = state.liveTutor;
    state.spaceInterrupted = Boolean(tutor?.active && tutor.isSpeaking);
    if (state.spaceInterrupted) tutor.interrupt();
    else if (!tutor?.active && "speechSynthesis" in window && (window.speechSynthesis.speaking || window.speechSynthesis.pending || state.speaking)) stopSpeech();
    state.spaceTimer = window.setTimeout(() => {
      if (!state.spaceDown || state.spaceLongPress) return;
      state.spaceLongPress = true;
      state.suppressSpaceClick = true;
      if (state.spaceInText) removeInsertedSpace(state.spaceTarget);
      if (authVisible()) authDictateEmail();
      else if (state.liveTutor?.active) startTalking();
      else if (liveReady()) setConversationMode(true).then(() => { if (state.spaceDown && state.liveTutor?.active) startTalking(); });
      else if (state.voiceGuideActive) beginListening();
      else startVoiceGuide();
    }, holdMs());
  }

  function isTextEntry(target) {
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest('input,textarea,select,[contenteditable="true"],.monaco-editor,[role="textbox"]'));
  }

  function handleKeyUp(event) {
    if (event.code !== "Space" || !state.spaceDown) return;
    const wasLong = state.spaceLongPress;
    const inText = state.spaceInText;
    state.spaceDown = false;
    if (state.spaceTimer) window.clearTimeout(state.spaceTimer);
    state.spaceTimer = null;
    if (!inText) event.preventDefault();
    if (wasLong) {
      stopTalking();
      state.authRecognition?.stop();
      if (state.listening) stopPushToTalk();
      window.setTimeout(() => { state.suppressSpaceClick = false; }, 0);
      return;
    }
    if (inText) return; // a short press in a text field is just a space
    state.suppressSpaceClick = true;
    window.setTimeout(() => { state.suppressSpaceClick = false; }, 0);
    if (authVisible()) authSpaceTap();
    else spaceTapAction();
  }

  // ---------- passkeys (WebAuthn) ----------
  const fromB64url = value => { const text = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="); return Uint8Array.from(atob(text), ch => ch.charCodeAt(0)).buffer; };
  const toB64url = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function passkeyLogin() {
    const error = $("#auth-error");
    error.hidden = true;
    if (!window.PublicKeyCredential) { error.hidden = false; error.textContent = "This browser does not support passkeys. Sign in with your password."; return; }
    try {
      const { challenge_id, options } = await request("/api/passkey/login/options", { method: "POST", body: JSON.stringify({ email: $("#auth-email").value.trim() }) });
      const credential = await navigator.credentials.get({ publicKey: { ...options, challenge: fromB64url(options.challenge), allowCredentials: (options.allowCredentials || []).map(item => ({ ...item, id: fromB64url(item.id) })) } });
      const result = await request("/api/passkey/login/verify", { method: "POST", body: JSON.stringify({ challenge_id, credential: {
        id: credential.id, rawId: toB64url(credential.rawId), type: credential.type, clientExtensionResults: credential.getClientExtensionResults(),
        response: { authenticatorData: toB64url(credential.response.authenticatorData), clientDataJSON: toB64url(credential.response.clientDataJSON), signature: toB64url(credential.response.signature), userHandle: credential.response.userHandle ? toB64url(credential.response.userHandle) : null },
      } }) });
      state.token = result.access_token;
      sessionStorage.setItem("access_token", state.token);
      $("#auth-view").hidden = true;
      $("#application").hidden = false;
      await loadApplication();
    } catch (failure) {
      error.hidden = false;
      error.textContent = failure?.name === "NotAllowedError" ? "Passkey sign-in was cancelled. Try again or use your password." : (failure.message || "Passkey sign-in failed. Use your password.");
    }
  }

  async function passkeyRegister() {
    try {
      if (!window.PublicKeyCredential) throw new Error("This browser does not support passkeys.");
      const options = await request("/api/passkey/register/options", { method: "POST" });
      const credential = await navigator.credentials.create({ publicKey: { ...options, challenge: fromB64url(options.challenge), user: { ...options.user, id: fromB64url(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map(item => ({ ...item, id: fromB64url(item.id) })) } });
      await request("/api/passkey/register/verify", { method: "POST", body: JSON.stringify({ credential: {
        id: credential.id, rawId: toB64url(credential.rawId), type: credential.type, clientExtensionResults: credential.getClientExtensionResults(),
        response: { attestationObject: toB64url(credential.response.attestationObject), clientDataJSON: toB64url(credential.response.clientDataJSON), transports: credential.response.getTransports?.() || [] },
      } }) });
      announce("Passkey added. You can now sign in with your fingerprint or device PIN.");
    } catch (failure) {
      announceError(failure?.name === "NotAllowedError" ? "Adding the passkey was cancelled." : (failure.message || "The passkey could not be added. Open the app at localhost."));
    }
  }

  // ---------- teacher panel ----------
  const teacherSay = message => { const node = $("#teacher-status"); node.hidden = !message; node.textContent = message; announce(message); };

  async function renderTeacher() {
    const root = $("#teacher-content");
    if (state.role !== "teacher") { root.innerHTML = "<p>Teacher access is required.</p>"; return; }
    root.innerHTML = "<p>Loading curriculum...</p>";
    try {
      const [chapters, students, materials, mapping, health] = await Promise.all([request("/api/teacher/curriculum"), request("/api/teacher/students"), request("/api/teacher/materials"), request("/api/teacher/mapping"), request("/api/health")]);
      const field = (name, label, value = "", area = false) => `<label>${label}${area ? `<textarea name="${name}" rows="3">${escapeHTML(value)}</textarea>` : `<input name="${name}" value="${escapeHTML(value)}">`}</label>`;
      root.innerHTML = `
        <div class="notice" role="status"><strong>Curriculum mapping:</strong> ${escapeHTML(mapping.status)}</div>
        ${health.sandbox?.isolated ? "" : `<div class="notice" role="alert"><strong>Code sandbox:</strong> ${escapeHTML(health.sandbox?.message || "unknown")}</div>`}
        <h2>Import or export the curriculum</h2>
        <p class="muted">Import a JSON file of chapters, lessons and exercises. Everything imported is a draft until you approve and publish it.</p>
        <form data-form="import-curriculum"><label>Curriculum JSON file<input type="file" name="file" accept=".json,application/json"></label><button class="button button-primary" type="submit">Import as drafts</button></form>
        <button class="button button-secondary" data-act="export-curriculum" type="button">Export curriculum as JSON</button>
        <h2>Add a chapter</h2>
        <form data-form="new-chapter">${field("title", "Chapter title")}${field("description", "Description")}${field("learning_objectives", "Learning objectives", "", true)}${field("textbook_ref", "Textbook reference (verified)")}${field("syllabus_ref", "Syllabus reference (verified)")}<button class="button button-primary" type="submit">Add chapter</button></form>
        ${chapters.map(chapter => `
          <section class="surface-card" aria-label="Chapter ${escapeHTML(chapter.title)}">
            <h2>${escapeHTML(chapter.title)} <small>${chapter.published ? "Published" : "Not published"}</small></h2>
            <div class="settings-actions">
              <button class="button button-secondary" data-act="chapter-publish" data-id="${chapter.id}" data-value="${!chapter.published}">${chapter.published ? "Unpublish chapter" : "Publish chapter"}</button>
              <button class="button button-secondary" data-act="chapter-delete" data-id="${chapter.id}">Delete chapter</button>
            </div>
            ${chapter.topics.map((topic, index) => `
              <article aria-label="Lesson ${escapeHTML(topic.title)}">
                <h3 aria-level="2">${escapeHTML(topic.title)} <small>${escapeHTML(topic.review_status)}, ${topic.published ? "published" : "not published"}</small></h3>
                <div class="settings-actions">
                  <button class="button button-secondary" data-act="topic-review" data-id="${topic.id}" data-value="approved">Approve</button>
                  <button class="button button-secondary" data-act="topic-review" data-id="${topic.id}" data-value="rejected">Reject</button>
                  <button class="button button-secondary" data-act="topic-publish" data-id="${topic.id}" data-value="${!topic.published}">${topic.published ? "Unpublish" : "Publish"}</button>
                  <button class="button button-secondary" data-act="topic-move" data-chapter="${chapter.id}" data-id="${topic.id}" data-dir="-1" ${index === 0 ? "disabled" : ""}>Move up</button>
                  <button class="button button-secondary" data-act="topic-move" data-chapter="${chapter.id}" data-id="${topic.id}" data-dir="1" ${index === chapter.topics.length - 1 ? "disabled" : ""}>Move down</button>
                  <button class="button button-secondary" data-act="topic-delete" data-id="${topic.id}">Delete lesson</button>
                </div>
                <details><summary>Edit lesson (saving sends it back for review)</summary>
                  <form data-form="edit-topic" data-id="${topic.id}" data-chapter="${chapter.id}">${field("title", "Title", topic.title)}${field("summary", "Summary", topic.summary)}${field("content", "Original explanation", topic.content, true)}${field("code", "Code example", topic.code, true)}${field("expected_output", "Expected output", topic.expected_output)}${field("task", "Practice task", topic.task)}${field("prerequisites", "Prerequisite lesson ids (comma separated)", topic.prerequisites)}${field("assessment_criteria", "Assessment criteria", topic.assessment_criteria)}${field("textbook_ref", "Textbook reference (verified)", topic.textbook_ref)}${field("syllabus_ref", "Syllabus reference (verified)", topic.syllabus_ref)}<button class="button button-primary" type="submit">Save lesson</button></form>
                </details>
                <p>Exercises: ${topic.exercises.length ? topic.exercises.map(e => `${escapeHTML(e.question)} <button class="button button-secondary" data-act="exercise-delete" data-id="${e.id}">Delete</button>`).join("; ") : "none yet"}</p>
                <details><summary>Add exercise</summary><form data-form="new-exercise" data-topic="${topic.id}">${field("question", "Question")}${field("expected_result", "Expected output")}${field("evaluation_criteria", "Evaluation criteria")}<button class="button button-primary" type="submit">Add exercise</button></form></details>
              </article>`).join("")}
            <details><summary>Add a lesson to this chapter</summary><form data-form="new-topic" data-chapter="${chapter.id}">${field("title", "Lesson title")}${field("summary", "Summary")}${field("content", "Original explanation", "", true)}${field("code", "Code example", "", true)}${field("expected_output", "Expected output")}${field("task", "Practice task")}${field("textbook_ref", "Textbook reference (verified)")}${field("syllabus_ref", "Syllabus reference (verified)")}<button class="button button-primary" type="submit">Add lesson</button></form></details>
          </section>`).join("")}
        <h2>Students</h2>
        ${students.length ? `<ul>${students.map(item => `<li>${escapeHTML(item.email)}: ${item.completed_count} of ${item.total} lessons. ${item.needs_revision.length ? `Needs revision: ${escapeHTML(item.needs_revision.join(", "))}.` : ""} <button class="button button-secondary" data-act="student-view" data-id="${item.id}">View details</button> <button class="button button-secondary" data-act="student-reset" data-id="${item.id}">Reset password</button></li>`).join("")}</ul>` : "<p>No students have registered yet.</p>"}
        <h2>Learning materials</h2>
        <form data-form="new-material">${field("title", "Title")}<label>Text or Markdown file<input type="file" name="file" accept=".txt,.md,text/plain,text/markdown"></label><button class="button button-primary" type="submit">Upload material</button></form>
        <ul>${materials.map(item => `<li>${escapeHTML(item.title)} (${item.characters} characters)</li>`).join("") || "<li>No materials yet.</li>"}</ul>`;
    } catch (failure) { root.innerHTML = `<p role="alert">${escapeHTML(failure.message || "The teacher page could not load.")}</p>`; }
  }

  async function teacherAction(event) {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const id = button.dataset.id;
    try {
      switch (button.dataset.act) {
        case "chapter-publish": await request(`/api/teacher/chapters/${id}/publish`, { method: "PUT", body: JSON.stringify({ published: button.dataset.value === "true" }) }); break;
        case "chapter-delete": if (!window.confirm("Delete this chapter and all its lessons permanently?")) return; await request(`/api/teacher/chapters/${id}?confirm=true`, { method: "DELETE" }); break;
        case "topic-review": await request(`/api/teacher/topics/${id}/review`, { method: "PUT", body: JSON.stringify({ status: button.dataset.value }) }); break;
        case "topic-publish": await request(`/api/teacher/topics/${id}/publish`, { method: "PUT", body: JSON.stringify({ published: button.dataset.value === "true" }) }); break;
        case "topic-delete": if (!window.confirm("Delete this lesson permanently?")) return; await request(`/api/teacher/topics/${id}?confirm=true`, { method: "DELETE" }); break;
        case "exercise-delete": if (!window.confirm("Delete this exercise permanently?")) return; await request(`/api/teacher/exercises/${id}?confirm=true`, { method: "DELETE" }); break;
        case "topic-move": {
          const chapters = await request("/api/teacher/curriculum");
          const ids = chapters.find(chapter => String(chapter.id) === button.dataset.chapter).topics.map(topic => topic.id);
          const from = ids.indexOf(Number(id)); const to = from + Number(button.dataset.dir);
          [ids[from], ids[to]] = [ids[to], ids[from]];
          await request(`/api/teacher/chapters/${button.dataset.chapter}/reorder`, { method: "POST", body: JSON.stringify({ topic_ids: ids }) });
          break;
        }
        case "student-reset": {
          if (!window.confirm("Create a temporary password for this student? Their current password will stop working.")) return;
          const reset = await request(`/api/teacher/students/${id}/reset-password`, { method: "POST" });
          teacherSay(`Temporary password for ${reset.email}: ${reset.temporary_password}. Give it to the student, who should change it after signing in.`);
          return;
        }
        case "export-curriculum": {
          const data = await request("/api/teacher/curriculum/export");
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
          link.download = "curriculum.json";
          link.click();
          URL.revokeObjectURL(link.href);
          teacherSay("Curriculum exported.");
          return;
        }
        case "student-view": {
          const detail = await request(`/api/teacher/students/${id}`);
          teacherSay(`${detail.email}: completed ${detail.completed_count} of ${detail.total}. Last opened: ${detail.last_opened || "none"}. Needs revision: ${detail.needs_revision.join(", ") || "none"}. Recent questions: ${detail.recent_questions.join(" | ") || "none"}.`);
          return;
        }
        default: return;
      }
      teacherSay("Saved.");
      renderTeacher();
    } catch (failure) { teacherSay(failure.message || "That action failed."); }
  }

  async function teacherSubmit(event) {
    const form = event.target.closest("[data-form]");
    if (!form) return;
    event.preventDefault();
    const data = Object.fromEntries([...new FormData(form).entries()].filter(([, value]) => typeof value === "string"));
    try {
      switch (form.dataset.form) {
        case "new-chapter": await request("/api/teacher/chapters", { method: "POST", body: JSON.stringify(data) }); break;
        case "new-topic": await request("/api/teacher/topics", { method: "POST", body: JSON.stringify({ ...data, chapter_id: Number(form.dataset.chapter) }) }); break;
        case "edit-topic": await request(`/api/teacher/topics/${form.dataset.id}`, { method: "PUT", body: JSON.stringify({ ...data, chapter_id: Number(form.dataset.chapter) }) }); break;
        case "new-exercise": await request("/api/teacher/exercises", { method: "POST", body: JSON.stringify({ ...data, topic_id: Number(form.dataset.topic) }) }); break;
        case "import-curriculum": {
          const file = form.querySelector('input[type="file"]').files[0];
          if (!file) { teacherSay("Choose a curriculum JSON file first."); return; }
          let parsed;
          try { parsed = JSON.parse(await file.text()); } catch { teacherSay("That file is not valid JSON."); return; }
          const result = await request("/api/teacher/curriculum/import", { method: "POST", body: JSON.stringify(parsed) });
          teacherSay(`Imported ${result.chapters} chapters, ${result.topics} lessons and ${result.exercises} exercises as drafts. ${result.warnings.join(" ")}`);
          renderTeacher();
          return;
        }
        case "new-material": {
          const file = form.querySelector('input[type="file"]').files[0];
          if (!file) { teacherSay("Choose a text or Markdown file first."); return; }
          await request("/api/teacher/materials", { method: "POST", body: JSON.stringify({ title: data.title || file.name, filename: file.name, content: (await file.text()).slice(0, 200000) }) });
          break;
        }
        default: return;
      }
      teacherSay("Saved.");
      renderTeacher();
    } catch (failure) { teacherSay(failure.message || "That could not be saved."); }
  }

  function bindEvents() {
    $("#auth-form").addEventListener("submit", onAuthSubmit);
    $("#auth-toggle").addEventListener("click", () => {
      state.authMode = state.authMode === "login" ? "register" : "login";
      showAuth();
      $("#auth-email").focus();
    });
    $("#voice-guide-start").addEventListener("click", () => state.voiceGuideActive ? exitVoiceGuide() : startVoiceGuide());
    document.addEventListener("click", event => {
      if (state.suppressSpaceClick && event.detail === 0) {
        state.suppressSpaceClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    document.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", cancelSpace);
    document.addEventListener("visibilitychange", () => { if (document.hidden) cancelSpace(); });
    $("#teacher-content").addEventListener("click", teacherAction);
    $("#teacher-content").addEventListener("submit", teacherSubmit);
    state.faceEnabled = localStorage.getItem("face_presence") === "on" && localStorage.getItem("face_consent") === "yes";
    syncFaceControls();
    $("#auth-face")?.addEventListener("change", onFaceToggle);
    $("#face-presence").addEventListener("change", onFaceToggle);
    if (state.faceEnabled && state.token) startFaceDetection(); // on the sign-in page face sign-in owns the camera
    $("#sign-out").addEventListener("click", signOut);
    $("#password-form").addEventListener("submit", changePassword);
    $("#passkey-login").addEventListener("click", passkeyLogin);
    $("#add-passkey").addEventListener("click", passkeyRegister);
    $("#push-to-talk").addEventListener("change", event => {
      state.pushToTalk = event.target.checked;
      localStorage.setItem("push_to_talk", String(state.pushToTalk));
      announce(state.pushToTalk ? "Push-to-talk on. It applies the next time the tutor starts." : "Push-to-talk off. The tutor will listen continuously the next time it starts.");
    });
    $$(".nav-button").forEach(button => button.addEventListener("click", () => setPage(button.dataset.page)));
    $$('[data-go]').forEach(button => button.addEventListener("click", () => setPage(button.dataset.go)));
    $("#lesson-complete").addEventListener("click", completeLesson);
    $("#lesson-open-workspace").addEventListener("click", () => {
      if (state.lesson) state.code = state.lesson.code || "";
      if (state.editor) state.editor.setValue(state.code);
      setPage("workspace");
    });
    $("#read-lesson").addEventListener("click", readLesson);
    $("#lesson-ask-tutor").addEventListener("click", () => { setPage("workspace"); $("#tutor-question").focus(); });
    $("#run-code").addEventListener("click", runCode);
    $("#ask-tutor").addEventListener("click", askTutor);
    $("#read-code").addEventListener("click", () => speak(state.editor ? state.editor.getValue() : state.code));
    $("#speak-answer").addEventListener("click", () => speak($("#tutor-answer").textContent));
    $("#stop-speech").addEventListener("click", stopSpeechAndResumeConversation);
    $("#stop-speech-top").addEventListener("click", stopSpeechAndResumeConversation);
    $("#voice-command").addEventListener("click", startVoiceCommand);
    $("#clear-output").addEventListener("click", () => { $("#program-output").textContent = "Output cleared."; announce("Program output cleared."); });
    $("#settings-form").addEventListener("submit", saveSettings);
    $("#speech-voice").addEventListener("change", event => {
      state.voiceURI = event.target.value;
      localStorage.setItem("speech_voice_uri", state.voiceURI);
    });
    $("#voice-language").addEventListener("change", setPreferredVoiceForLanguage);
    $("#test-voice").addEventListener("click", () => speak("Hello. I'm your CodeLearn tutor. Let's learn one small idea at a time."));
    $("#talking-amount").addEventListener("change", event => {
      state.talkingAmount = event.target.value;
      localStorage.setItem("talking_amount", state.talkingAmount);
      announce(`Talking amount set to ${state.talkingAmount}.`);
    });
    $("#voice-guide-enabled").addEventListener("change", event => {
      state.voiceGuideEnabled = event.target.checked;
      localStorage.setItem("voice_guide_enabled", String(state.voiceGuideEnabled));
      $("#voice-guide-start").disabled = !state.voiceGuideEnabled;
      if (!state.voiceGuideEnabled && state.voiceGuideActive) exitVoiceGuide();
      announce(`Voice Guide Mode ${state.voiceGuideEnabled ? "enabled" : "disabled"}.`);
    });
    $("#conversation-mode-enabled").addEventListener("change", event => setConversationMode(event.target.checked));
    $("#gemini-voice").addEventListener("change", event => {
      state.liveVoice = event.target.value;
      localStorage.setItem("gemini_live_voice", state.liveVoice);
    });
    $("#speech-rate").addEventListener("input", event => { $("#speech-rate-value").textContent = Number(event.target.value).toFixed(1); });
    $("#test-speech").addEventListener("click", () => speak("Speech settings are working."));
    document.addEventListener("keydown", handleKeyboard, true);
    if ("speechSynthesis" in window) {
      renderSpeechVoices();
      window.speechSynthesis.addEventListener?.("voiceschanged", renderSpeechVoices);
      window.speechSynthesis.onvoiceschanged = renderSpeechVoices;
    }
    window.addEventListener("resize", () => { if (state.editor && state.page === "workspace") state.editor.layout(); });
  }

  bindEvents();
  if (state.token) {
    $("#application").hidden = false;
    $("#auth-view").hidden = true;
    loadApplication();
  } else {
    showAuth();
  }
})();
