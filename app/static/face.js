(() => {
  "use strict";
  // Optional face-PRESENCE detection. It only answers "is a face in front of the camera?" with a small detector that runs in this browser.
  // No frame is stored, uploaded or compared with anything; there is no recognition, identity, emotion or attention analysis.
  const BASE = "/static/vendor/face-api";
  let libraryPromise = null;

  function loadLibrary() {
    if (window.faceapi?.nets?.tinyFaceDetector?.isLoaded) return Promise.resolve(window.faceapi);
    if (!libraryPromise) {
      libraryPromise = new Promise((resolve, reject) => {
        if (window.faceapi) { resolve(window.faceapi); return; }
        const script = document.createElement("script");
        script.src = `${BASE}/face-api.js`;
        script.onload = () => resolve(window.faceapi);
        script.onerror = () => reject(new Error("The face detector could not be loaded."));
        document.head.appendChild(script);
      }).then(async api => {
        await api.nets.tinyFaceDetector.loadFromUri(BASE);
        return api;
      }).catch(error => { libraryPromise = null; throw error; });
    }
    return libraryPromise;
  }

  class FacePresence {
    constructor({ onFace, onNoFace, onError, onStatus, timeoutMs, framesNeeded, intervalMs }) {
      this.onFace = onFace || (() => {});
      this.onNoFace = onNoFace || (() => {});
      this.onError = onError || (() => {});
      this.onStatus = onStatus || (() => {});
      this.timeoutMs = timeoutMs || 30000;
      this.framesNeeded = framesNeeded || 3;
      this.intervalMs = intervalMs || 400;
      this.running = false;
      this.stream = null;
      this.video = null;
      this.timer = null;
    }

    get active() { return this.running; }

    async start() {
      if (this.running) return;
      this.running = true;
      this.onStatus("Camera permission requested. Looking for you.");
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: "user" }, audio: false });
      } catch (error) {
        this.running = false;
        this.onError(error?.name === "NotAllowedError" || error?.name === "SecurityError" ? "denied" : error?.name === "NotFoundError" ? "no-camera" : "failed");
        return;
      }
      if (!this.running) { this.releaseCamera(); return; } // stopped while permission was pending
      try {
        this.video = document.createElement("video");
        this.video.muted = true;
        this.video.playsInline = true;
        this.video.setAttribute("aria-hidden", "true");
        this.video.style.cssText = "position:fixed;left:-9999px;top:0;width:320px;height:240px;pointer-events:none;";
        document.body.appendChild(this.video);
        this.video.srcObject = this.stream;
        await this.video.play();
        this.api = await loadLibrary();
      } catch {
        const stoppedOnPurpose = !this.running; // the student switched the camera off while it was still starting
        this.stop();
        if (!stoppedOnPurpose) this.onError("failed");
        return;
      }
      if (!this.running) return;
      this.startedAt = Date.now();
      this.consecutive = 0;
      this.tick();
    }

    async tick() {
      if (!this.running) return;
      let found = false;
      try {
        const faces = await this.api.detectAllFaces(this.video, new this.api.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }));
        found = faces.length > 0;
      } catch { found = false; }
      if (!this.running) return;
      this.consecutive = found ? this.consecutive + 1 : 0;
      if (this.consecutive >= this.framesNeeded) { this.stop(); this.onFace(); return; }
      if (Date.now() - this.startedAt >= this.timeoutMs) { this.stop(); this.onNoFace(); return; }
      this.timer = window.setTimeout(() => this.tick(), this.intervalMs);
    }

    releaseCamera() {
      this.stream?.getTracks().forEach(track => track.stop());
      this.stream = null;
    }

    stop() {
      this.running = false;
      if (this.timer) window.clearTimeout(this.timer);
      this.timer = null;
      this.releaseCamera();
      if (this.video) { this.video.srcObject = null; this.video.remove(); this.video = null; }
    }
  }

  window.CodeLearnFace = { FacePresence, supported: () => Boolean(navigator.mediaDevices?.getUserMedia) };
})();
