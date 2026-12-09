(() => {
  "use strict";

  const INPUT_RATE = 16000;
  const OUTPUT_RATE = 24000;
  const VOICES = new Set(["Kore", "Puck"]);

  function microphoneError(error) {
    if (!window.isSecureContext) return "Microphone access requires a secure connection. Open CodeLearn at http://127.0.0.1:8000 or http://localhost:8000.";
    if (error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError") return "Microphone access is blocked. Allow it for CodeLearn in your browser's address bar, then try again.";
    if (error?.name === "NotFoundError" || error?.name === "DevicesNotFoundError") return "No microphone was found. Connect a microphone and try again.";
    if (error?.name === "NotReadableError" || error?.name === "TrackStartError") return "The microphone is busy or unavailable. Close other apps using it and try again.";
    return "CodeLearn could not start the microphone. Check your browser microphone settings and try again.";
  }

  class GeminiLiveTutor {
    constructor({ token, voice, codingContext, onStatus, onTranscript, onError, onAction, onVoiceState, onStall, pushToTalk, language, greetReason, responseTimeoutMs }) {
      this.token = token;
      this.voice = VOICES.has(voice) ? voice : "Kore";
      this.codingContext = codingContext || {};
      this.onStatus = onStatus;
      this.onTranscript = onTranscript;
      this.onError = onError;
      this.onAction = onAction;
      this.onVoiceState = onVoiceState || (() => {});
      this.pushToTalk = Boolean(pushToTalk);
      this.talking = !this.pushToTalk;
      this.language = language || "en-IN";
      this.voiceState = "idle";
      this.greeted = false;
      this.greetReason = greetReason || "start";
      this.responseTimeoutMs = responseTimeoutMs || 25000;
      this.onStall = onStall || (() => {});
      this.watchdog = null;
      this.dropAudio = false;
      this.active = false;
      this.socket = null;
      this.stream = null;
      this.audioContext = null;
      this.source = null;
      this.processor = null;
      this.muteGain = null;
      this.playbackNodes = new Set();
      this.nextPlaybackTime = 0;
      this.playbackFinishTimer = null;
      this.reconnectTimer = null;
      this.stableTimer = null;
      this.reconnectAttempts = 0;
      this.history = [];
      this.currentUserText = "";
      this.currentTutorText = "";
    }

    async start() {
      if (this.active) return;
      if (!window.isSecureContext) throw new Error(microphoneError());
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone access is unavailable in this browser. Open CodeLearn in current Google Chrome or Microsoft Edge.");
      this.active = true;
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: { ideal: 1 },
            echoCancellation: { ideal: true },
            noiseSuppression: { ideal: true },
            autoGainControl: { ideal: true },
          },
          video: false,
        });
        if (!this.active) {
          this.stopResources();
          return;
        }
        const trackSettings = this.stream.getAudioTracks()[0]?.getSettings?.();
        if (trackSettings?.echoCancellation === false) {
          this.onStatus("Your browser could not enable echo cancellation. Headphones can help prevent speaker echo.");
        }
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) throw new Error("Live audio is unavailable in this browser. Update Google Chrome or Microsoft Edge.");
        try {
          this.audioContext = new AudioContextClass({ sampleRate: INPUT_RATE });
        } catch {
          this.audioContext = new AudioContextClass();
        }
        await this.audioContext.audioWorklet.addModule("/static/gemini-live-worklet.js");
        this.source = this.audioContext.createMediaStreamSource(this.stream);
        this.processor = new AudioWorkletNode(this.audioContext, "gemini-live-microphone", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        this.muteGain = this.audioContext.createGain();
        this.muteGain.gain.value = 0;
        this.processor.port.onmessage = event => this.sendAudio(event.data);
        this.source.connect(this.processor);
        this.processor.connect(this.muteGain);
        this.muteGain.connect(this.audioContext.destination);
        await this.audioContext.resume();
        this.connect();
      } catch (error) {
        this.active = false;
        this.stopResources();
        throw new Error(error?.name ? microphoneError(error) : error.message || microphoneError(error));
      }
    }

    connect() {
      if (!this.active) return;
      this.onStatus(this.reconnectAttempts ? "Reconnecting to Gemini Live…" : "Connecting to Gemini Live…");
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      let socket;
      try {
        socket = new WebSocket(`${scheme}//${location.host}/ws/gemini/live?token=${encodeURIComponent(this.token)}`);
      } catch {
        this.scheduleReconnect();
        return;
      }
      this.socket = socket;
      socket.onopen = () => {
        if (!this.active) {
          socket.close(1000, "Conversation stopped");
          return;
        }
        socket.send(JSON.stringify({
          type: "context",
          voice: this.voice,
          history: this.history.slice(-8),
          coding_context: this.codingContext,
          language: this.language,
        }));
      };
      socket.onmessage = event => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          this.onStatus("Gemini Live sent an unreadable response. Reconnecting…");
          socket.close();
          return;
        }
        this.handleMessage(message);
      };
      socket.onerror = () => this.onStatus("Gemini Live connection interrupted.");
      socket.onclose = event => {
        if (this.socket === socket) this.socket = null;
        this.stopPlayback();
        if (this.active && event.code === 1008) {
          this.fail("Your CodeLearn session has expired. Sign in again to use Gemini Live.");
        } else if (this.active) this.scheduleReconnect();
      };
    }

    handleMessage(message) {
      if (message.type === "connected") {
        this.onStatus(this.pushToTalk ? "Gemini Live is connected. Hold Space to talk." : "Gemini Live is connected. Listening; speak naturally.");
        this.setVoiceState("ready");
        if (!this.greeted) {
          this.greeted = true;
          if (this.greetReason !== "none") this.sendJson({ type: "greet", reason: this.greetReason });
          if (this.greetReason === "start" || this.greetReason === "face") this.armWatchdog();
        }
        this.stableTimer = window.setTimeout(() => { this.reconnectAttempts = 0; }, 30000);
      } else if (message.type === "input_transcription") {
        this.currentUserText += message.text || "";
        this.onTranscript("user", message.text || "", this.currentUserText);
      } else if (message.type === "output_transcription") {
        this.clearWatchdog();
        this.currentTutorText += message.text || "";
        this.onTranscript("tutor", message.text || "", this.currentTutorText);
      } else if (message.type === "audio") {
        if (this.dropAudio) return;
        this.clearWatchdog();
        this.setVoiceState("speaking");
        this.playAudio(message.data);
      } else if (message.type === "interrupted") {
        this.stopPlayback();
        this.dropAudio = false;
        this.setVoiceState("interrupted");
        window.setTimeout(() => { if (this.voiceState === "interrupted") this.setVoiceState(this.talking && this.pushToTalk ? "listening" : "ready"); }, 500);
        this.onStatus("I heard you. Listening.");
        this.saveTranscriptTurn();
      } else if (message.type === "turn_complete") {
        this.clearWatchdog();
        this.dropAudio = false;
        this.saveTranscriptTurn();
        this.finishPlaybackWhenDrained();
      } else if (message.type === "action") {
        this.clearWatchdog();
        this.runAction(message);
      } else if (message.type === "reconnect") {
        this.onStatus("Gemini Live is reconnecting to protect your conversation.");
      } else if (message.type === "error") {
        this.clearWatchdog();
        if (this.voiceState === "processing") this.setVoiceState("ready");
        this.onStatus(message.message || "Gemini Live encountered a connection problem.");
        if (message.recoverable === false) this.fail(message.message || "Gemini Live could not start.");
      }
    }

    // The tutor may only request allowlisted website actions; the page executes them and reports the true result.
    async runAction(message) {
      let result;
      try {
        result = this.onAction ? await this.onAction(String(message.name || ""), message.args || {}) : { ok: false, message: "Website actions are not available." };
      } catch (error) {
        result = { ok: false, message: error?.message || "The action failed." };
      }
      const socket = this.socket;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "action_result", id: message.id, ok: result?.ok === true, message: String(result?.message || "").slice(0, 4000) }));
      }
    }

    saveTranscriptTurn() {
      const question = this.currentUserText.trim();
      const answer = this.currentTutorText.trim();
      if (question && answer) {
        this.history.push({ question, answer });
        this.history = this.history.slice(-8);
      }
      this.currentUserText = "";
      this.currentTutorText = "";
      this.onTranscript("turn_complete", "", "");
    }

    sendAudio(buffer) {
      const socket = this.socket;
      if (!this.active || !socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 131072) return;
      if (this.pushToTalk && !this.talking) return; // push-to-talk: the microphone is only sent while Space is held
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
      socket.send(JSON.stringify({ type: "audio", data: btoa(binary) }));
    }

    sendJson(payload) {
      const socket = this.socket;
      if (this.active && socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
    }

    setVoiceState(next) {
      if (this.voiceState === next) return;
      this.voiceState = next;
      this.onVoiceState(next);
    }

    get isSpeaking() { return this.playbackNodes.size > 0; }

    // Push-to-talk: start sending the microphone (and interrupt the tutor), or end the student's turn.
    setTalking(on) {
      if (!this.active || on === this.talking) return;
      this.talking = on;
      if (on) {
        this.dropAudio = this.isSpeaking;
        this.stopPlayback();
        this.setVoiceState("listening");
        this.onStatus("Listening. Release Space when you're done.");
      } else {
        const silence = new Uint8Array(22400); // 0.7 s of silence so the server detects the end of speech
        let binary = "";
        for (let index = 0; index < silence.length; index += 1) binary += String.fromCharCode(silence[index]);
        this.sendJson({ type: "audio", data: btoa(binary) });
        this.sendJson({ type: "audio_end" });
        this.setVoiceState("processing");
        this.armWatchdog();
        this.onStatus("Thinking.");
      }
    }

    // The "Thinking" state must never be permanent: if the tutor says nothing in time, say so, reset, and let the student retry.
    armWatchdog() {
      this.clearWatchdog();
      this.watchdog = window.setTimeout(() => {
        this.watchdog = null;
        if (!this.active) return;
        this.setVoiceState("error");
        this.onStatus("The tutor did not answer in time. Please try again.");
        this.onStall();
        window.setTimeout(() => { if (this.voiceState === "error") this.setVoiceState("ready"); }, 1500);
      }, this.responseTimeoutMs);
    }

    clearWatchdog() {
      if (this.watchdog) window.clearTimeout(this.watchdog);
      this.watchdog = null;
    }

    // One tutor: a typed question goes into the same live conversation as spoken ones.
    sendText(text) {
      const typed = String(text || "").trim().slice(0, 1000);
      if (!typed || !this.active) return false;
      if (this.isSpeaking) { this.dropAudio = true; this.stopPlayback(); }
      this.sendJson({ type: "text", text: typed });
      this.setVoiceState("processing");
      this.armWatchdog();
      return true;
    }

    nudge() { this.sendJson({ type: "nudge" }); this.armWatchdog(); }

    // A tap while the tutor is speaking: silence it immediately and have it ask whether to continue.
    interrupt() {
      this.dropAudio = true;
      this.stopPlayback();
      this.setVoiceState("interrupted");
      this.sendJson({ type: "interrupt" });
      this.armWatchdog();
    }

    playAudio(encoded) {
      if (!this.audioContext || !encoded) return;
      try {
        const binary = atob(encoded);
        const samples = Math.floor(binary.length / 2);
        if (!samples) return;
        const audio = this.audioContext.createBuffer(1, samples, OUTPUT_RATE);
        const channel = audio.getChannelData(0);
        const view = new DataView(new ArrayBuffer(binary.length));
        for (let index = 0; index < binary.length; index += 1) view.setUint8(index, binary.charCodeAt(index));
        for (let index = 0; index < samples; index += 1) channel[index] = view.getInt16(index * 2, true) / 32768;
        const source = this.audioContext.createBufferSource();
        source.buffer = audio;
        source.connect(this.audioContext.destination);
        source.onended = () => this.playbackNodes.delete(source);
        const startAt = Math.max(this.audioContext.currentTime + 0.025, this.nextPlaybackTime);
        source.start(startAt);
        this.nextPlaybackTime = startAt + audio.duration;
        this.playbackNodes.add(source);
        this.onStatus("Gemini is speaking. You can interrupt at any time.");
      } catch {
        this.onStatus("Gemini audio could not be played. Check your browser audio output.");
      }
    }

    finishPlaybackWhenDrained() {
      if (this.playbackFinishTimer) window.clearTimeout(this.playbackFinishTimer);
      const remaining = this.audioContext ? Math.max(0, this.nextPlaybackTime - this.audioContext.currentTime) : 0;
      this.playbackFinishTimer = window.setTimeout(() => {
        this.playbackFinishTimer = null;
        this.nextPlaybackTime = 0;
        if (this.active) {
          this.onStatus(this.pushToTalk ? "Hold Space to talk." : "Listening. Speak whenever you're ready.");
          this.setVoiceState(this.talking && this.pushToTalk ? "listening" : "ready");
        }
      }, remaining * 1000 + 80);
    }

    stopPlayback() {
      if (this.playbackFinishTimer) window.clearTimeout(this.playbackFinishTimer);
      this.playbackFinishTimer = null;
      for (const source of this.playbackNodes) {
        source.onended = null;
        try { source.stop(); } catch { /* Playback may have ended already. */ }
        source.disconnect();
      }
      this.playbackNodes.clear();
      this.nextPlaybackTime = 0;
    }

    scheduleReconnect() {
      if (!this.active || this.reconnectTimer) return;
      if (this.stableTimer) window.clearTimeout(this.stableTimer);
      this.stableTimer = null;
      if (this.reconnectAttempts >= 5) {
        this.fail("Gemini Live could not reconnect after several attempts. Check your internet connection and try again.");
        return;
      }
      const delay = Math.min(8000, 500 * (2 ** this.reconnectAttempts));
      this.reconnectAttempts += 1;
      this.onStatus(`Gemini Live disconnected. Reconnecting in ${Math.ceil(delay / 1000)} seconds.`);
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    }

    fail(message) {
      this.active = false;
      this.stopResources();
      this.onError(message);
    }

    stopResources() {
      if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
      if (this.stableTimer) window.clearTimeout(this.stableTimer);
      this.reconnectTimer = null;
      this.stableTimer = null;
      const socket = this.socket;
      this.socket = null;
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000, "Conversation stopped");
      }
      this.stopPlayback();
      this.processor?.disconnect();
      this.source?.disconnect();
      this.muteGain?.disconnect();
      this.processor = null;
      this.source = null;
      this.muteGain = null;
      this.stream?.getTracks().forEach(track => track.stop());
      this.stream = null;
      if (this.audioContext && this.audioContext.state !== "closed") this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }

    stop() {
      this.active = false;
      this.clearWatchdog();
      this.stopResources();
    }
  }

  window.CodeLearnGeminiLive = GeminiLiveTutor;
})();
