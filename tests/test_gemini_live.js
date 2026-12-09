import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

function loadGeminiLive({ getUserMedia, secureContext = true } = {}) {
  const sockets = [];
  const sources = [];
  const audioContexts = [];
  const mediaRequests = [];

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(message) {
      this.sent.push(JSON.parse(message));
    }

    close(code = 1000) {
      this.readyState = FakeWebSocket.CLOSED;
      queueMicrotask(() => this.onclose?.({ code }));
    }

    receive(message) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
  }

  class FakeAudioContext {
    constructor() {
      this.currentTime = 0;
      this.state = "running";
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      audioContexts.push(this);
    }

    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }

    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }

    createBuffer(_channels, length, sampleRate) {
      return { duration: length / sampleRate, getChannelData: () => new Float32Array(length) };
    }

    createBufferSource() {
      const source = {
        stopped: false,
        connect() {},
        start() {},
        stop() { this.stopped = true; },
        disconnect() {},
      };
      sources.push(source);
      return source;
    }

    async resume() {}
    async close() { this.state = "closed"; }
  }

  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null };
    }
    connect() {}
    disconnect() {}
  }

  const track = { getSettings: () => ({ echoCancellation: true }), stop() {} };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const navigator = {
    mediaDevices: {
      getUserMedia: async constraints => {
        mediaRequests.push(constraints);
        return getUserMedia ? getUserMedia(constraints) : stream;
      },
    },
  };
  const window = {
    isSecureContext: secureContext,
    AudioContext: FakeAudioContext,
    setTimeout,
    clearTimeout,
  };
  const context = {
    window,
    navigator,
    location: { protocol: "http:", host: "127.0.0.1:8000" },
    WebSocket: FakeWebSocket,
    AudioWorkletNode: FakeAudioWorkletNode,
    btoa: value => Buffer.from(value, "binary").toString("base64"),
    atob: value => Buffer.from(value, "base64").toString("binary"),
    setTimeout,
    clearTimeout,
    console,
  };
  const source = fs.readFileSync(new URL("../app/static/gemini-live.js", import.meta.url), "utf8");
  vm.runInNewContext(source, context);
  return { GeminiLiveTutor: window.CodeLearnGeminiLive, sockets, sources, audioContexts, mediaRequests };
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

test("streams microphone audio, plays Gemini audio, interrupts, and restores recent transcript after reconnect", async t => {
  const harness = loadGeminiLive();
  const statuses = [];
  const transcripts = [];
  const tutor = new harness.GeminiLiveTutor({
    token: "test-session-token",
    voice: "Puck",
    codingContext: { lesson: "Variables", code: "value = 1" },
    onStatus: message => statuses.push(message),
    onTranscript: (...entry) => transcripts.push(entry),
    onError: message => assert.fail(message),
  });
  t.after(() => tutor.stop());

  await tutor.start();
  await wait(0);
  assert.equal(harness.mediaRequests.length, 1);
  assert.equal(harness.mediaRequests[0].audio.echoCancellation.ideal, true);
  assert.equal(harness.sockets[0].url.includes("test-session-token"), true);
  assert.equal(harness.sockets[0].sent[0].type, "context");
  assert.equal(harness.sockets[0].sent[0].voice, "Puck");

  const processor = tutor.processor;
  processor.port.onmessage({ data: new Int16Array([1, 2]).buffer });
  assert.equal(harness.sockets[0].sent.at(-1).type, "audio");

  const socket = harness.sockets[0];
  socket.receive({ type: "connected" });
  socket.receive({ type: "input_transcription", text: "What is a variable?" });
  socket.receive({ type: "output_transcription", text: "A variable stores a value." });
  socket.receive({ type: "audio", data: Buffer.from([1, 0, 2, 0]).toString("base64") });
  assert.equal(harness.sources.length, 1);
  socket.receive({ type: "turn_complete" });
  assert.equal(JSON.stringify(tutor.history), JSON.stringify([{ question: "What is a variable?", answer: "A variable stores a value." }]));

  socket.receive({ type: "audio", data: Buffer.from([1, 0]).toString("base64") });
  socket.receive({ type: "interrupted" });
  assert.equal(harness.sources[1].stopped, true);
  assert.ok(statuses.includes("I heard you. Listening."));
  assert.equal(transcripts.some(entry => entry[0] === "user"), true);

  socket.close(1012);
  await wait(550);
  assert.equal(harness.sockets.length, 2);
  assert.equal(JSON.stringify(harness.sockets[1].sent[0].history), JSON.stringify(tutor.history));
  assert.ok(statuses.some(message => message.includes("Reconnecting")));
});

test("reports blocked microphone permission and insecure-context errors clearly", async () => {
  const denied = loadGeminiLive({
    getUserMedia: async () => {
      const error = new Error("Permission denied");
      error.name = "NotAllowedError";
      throw error;
    },
  });
  const deniedTutor = new denied.GeminiLiveTutor({ token: "token", onStatus() {}, onTranscript() {}, onError() {} });
  await assert.rejects(deniedTutor.start(), /Microphone access is blocked/);

  const insecure = loadGeminiLive({ secureContext: false });
  const insecureTutor = new insecure.GeminiLiveTutor({ token: "token", onStatus() {}, onTranscript() {}, onError() {} });
  await assert.rejects(insecureTutor.start(), /secure connection/);
});

test("resamples microphone frames to 16 kHz signed PCM chunks", () => {
  let processorType;
  const context = {
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (buffer, transfer) => posted.push({ buffer, transfer }) };
      }
    },
    sampleRate: 48000,
    registerProcessor: (name, type) => {
      assert.equal(name, "gemini-live-microphone");
      processorType = type;
    },
  };
  const posted = [];
  const source = fs.readFileSync(new URL("../app/static/gemini-live-worklet.js", import.meta.url), "utf8");
  vm.runInNewContext(source, context);

  const processor = new processorType();
  processor.process([[new Float32Array(3072).fill(0.25)]], [[new Float32Array(128)]]);

  assert.equal(posted.length, 1);
  assert.equal(posted[0].buffer.byteLength, 1024 * 2);
  assert.equal(posted[0].transfer.length, 1);
  assert.equal(new Int16Array(posted[0].buffer)[0], 8192);
});

test("executes tutor website actions through the page and reports the real result", async t => {
  const harness = loadGeminiLive();
  const calls = [];
  const tutor = new harness.GeminiLiveTutor({
    token: "test-session-token",
    voice: "Kore",
    onStatus: () => {},
    onTranscript: () => {},
    onError: message => assert.fail(message),
    onAction: async (name, args) => {
      calls.push([name, args]);
      return name === "open_page" ? { ok: true, message: "The code editor page is now open." } : { ok: false, message: "Nope." };
    },
  });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  const socket = harness.sockets[0];
  socket.receive({ type: "action", id: "call-1", name: "open_page", args: { page: "workspace" } });
  socket.receive({ type: "action", id: "call-2", name: "run_code", args: {} });
  await wait(0);
  const results = socket.sent.filter(item => item.type === "action_result");
  assert.equal(JSON.stringify(calls), JSON.stringify([["open_page", { page: "workspace" }], ["run_code", {}]]));
  assert.equal(results[0].id, "call-1");
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
});

test("push-to-talk gates the microphone, sends trailing silence then ends the turn on release", async t => {
  const harness = loadGeminiLive();
  const states = [];
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", pushToTalk: true, onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message), onVoiceState: state => states.push(state) });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  const socket = harness.sockets[0];
  const audioCount = () => socket.sent.filter(item => item.type === "audio").length;
  const frame = () => tutor.processor.port.onmessage({ data: new Int16Array([1, 2]).buffer });
  frame();
  assert.equal(audioCount(), 0, "audio must not leave the browser while Space is not held");
  tutor.setTalking(true);
  frame();
  assert.equal(audioCount(), 1);
  tutor.setTalking(false);
  const tail = socket.sent.slice(-2);
  assert.equal(JSON.stringify(tail.map(item => item.type)), JSON.stringify(["audio", "audio_end"]));
  const silence = Buffer.from(tail[0].data, "base64");
  assert.equal(silence.length, 22400);
  assert.equal(silence.every(byte => byte === 0), true);
  const before = audioCount();
  frame();
  assert.equal(audioCount(), before, "microphone must be gated again after release");
  assert.ok(states.includes("listening") && states.includes("processing"));
});

test("hands-free mode (push-to-talk off) streams the microphone continuously", async t => {
  const harness = loadGeminiLive();
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", pushToTalk: false, onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message) });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  tutor.processor.port.onmessage({ data: new Int16Array([1, 2]).buffer });
  assert.equal(harness.sockets[0].sent.filter(item => item.type === "audio").length, 1);
});

test("greets once, a tap interrupts and drops stale audio, and nudges are sent", async t => {
  const harness = loadGeminiLive();
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", pushToTalk: true, language: "en-IN", onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message) });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  const socket = harness.sockets[0];
  assert.equal(socket.sent[0].language, "en-IN");
  socket.receive({ type: "connected" });
  socket.receive({ type: "connected" });
  assert.equal(socket.sent.filter(item => item.type === "greet").length, 1, "a reconnect must not greet again");
  socket.receive({ type: "audio", data: Buffer.from([1, 0, 2, 0]).toString("base64") });
  assert.equal(tutor.isSpeaking, true);
  tutor.interrupt();
  assert.equal(socket.sent.at(-1).type, "interrupt");
  assert.equal(tutor.isSpeaking, false);
  const sources = harness.sources.length;
  socket.receive({ type: "audio", data: Buffer.from([1, 0, 2, 0]).toString("base64") });
  assert.equal(harness.sources.length, sources, "audio from the interrupted answer must not play");
  socket.receive({ type: "interrupted" });
  socket.receive({ type: "audio", data: Buffer.from([1, 0, 2, 0]).toString("base64") });
  assert.equal(harness.sources.length, sources + 1, "the new answer plays after the interruption is confirmed");
  tutor.nudge();
  assert.equal(socket.sent.at(-1).type, "nudge");
});

test("a failing or missing action handler is reported as failed, never as success", async t => {
  const harness = loadGeminiLive();
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message), onAction: async () => { throw new Error("The editor is not open."); } });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  const socket = harness.sockets[0];
  socket.receive({ type: "action", id: "a1", name: "read_code", args: {} });
  await wait(0);
  const result = socket.sent.find(item => item.type === "action_result" && item.id === "a1");
  assert.equal(result.ok, false);
  assert.equal(result.message, "The editor is not open.");
  tutor.onAction = undefined;
  socket.receive({ type: "action", id: "a2", name: "run_code", args: {} });
  await wait(0);
  assert.equal(socket.sent.find(item => item.id === "a2").ok, false);
});

test("the Thinking state can never be permanent: a silent tutor is reported and the state resets", async t => {
  const harness = loadGeminiLive();
  const states = [];
  let stalled = 0;
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", pushToTalk: true, responseTimeoutMs: 40, greetReason: "none", onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message), onVoiceState: state => states.push(state), onStall: () => { stalled += 1; } });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  tutor.setTalking(true);
  tutor.setTalking(false);
  assert.equal(tutor.voiceState, "processing");
  await wait(120);
  assert.equal(stalled, 1);
  assert.ok(states.includes("error"));
  await wait(1700);
  assert.equal(tutor.voiceState, "ready", "after the failure the student can ask again");
});

test("an answer that arrives in time cancels the watchdog, and so does closing the tutor", async t => {
  const harness = loadGeminiLive();
  let stalled = 0;
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", pushToTalk: true, responseTimeoutMs: 60, greetReason: "none", onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message), onStall: () => { stalled += 1; } });
  await tutor.start();
  await wait(0);
  tutor.setTalking(true);
  tutor.setTalking(false);
  harness.sockets[0].receive({ type: "output_transcription", text: "Hello" });
  await wait(150);
  assert.equal(stalled, 0, "a tutor that is answering must not be reported as stalled");
  tutor.setTalking(true);
  tutor.setTalking(false);
  tutor.stop();
  await wait(150);
  assert.equal(stalled, 0, "stopping the tutor clears the watchdog");
});

test("typed questions are sent into the same live conversation", async t => {
  const harness = loadGeminiLive();
  const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", greetReason: "none", onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message) });
  t.after(() => tutor.stop());
  await tutor.start();
  await wait(0);
  const socket = harness.sockets[0];
  assert.equal(tutor.sendText("   "), false);
  assert.equal(tutor.sendText("What is a loop?"), true);
  assert.equal(JSON.stringify(socket.sent.at(-1)), JSON.stringify({ type: "text", text: "What is a loop?" }));
  assert.equal(tutor.voiceState, "processing");
  tutor.sendText("x".repeat(5000));
  assert.equal(socket.sent.at(-1).text.length, 1000);
});

test("the greeting reason is passed on: start, face already greeted by the page, or none", async t => {
  for (const [reason, expected] of [["start", "start"], ["face_done", "face_done"], ["none", null]]) {
    const harness = loadGeminiLive();
    const tutor = new harness.GeminiLiveTutor({ token: "t", voice: "Kore", greetReason: reason, onStatus: () => {}, onTranscript: () => {}, onError: message => assert.fail(message) });
    await tutor.start();
    await wait(0);
    harness.sockets[0].receive({ type: "connected" });
    const greets = harness.sockets[0].sent.filter(item => item.type === "greet");
    if (expected === null) assert.equal(greets.length, 0);
    else assert.equal(greets[0].reason, expected);
    tutor.stop();
  }
});
