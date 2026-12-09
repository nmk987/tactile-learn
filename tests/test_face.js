// Unit tests for app/static/face.js (face-PRESENCE detection) with a fake camera and a fake detector.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function load({ permission = "granted", detections = [] } = {}) {
  const tracks = [];
  const videos = [];
  let cameras = 0;
  let index = 0;
  const window = {
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id),
    faceapi: { nets: { tinyFaceDetector: { isLoaded: true } }, TinyFaceDetectorOptions: class {}, detectAllFaces: async () => { const found = detections[Math.min(index, detections.length - 1)]; index += 1; return found ? [{ score: 0.9 }] : []; } },
  };
  const document = {
    createElement: () => { const el = { style: {}, setAttribute() {}, play: async () => {}, remove() { el.removed = true; }, srcObject: null }; videos.push(el); return el; },
    body: { appendChild() {} }, head: { appendChild() {} },
  };
  const navigator = { mediaDevices: { getUserMedia: async () => {
    if (permission !== "granted") { const error = new Error(permission); error.name = permission; throw error; }
    cameras += 1;
    const track = { stopped: false, stop() { track.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track] };
  } } };
  const context = vm.createContext({ window, document, navigator, Date, Promise, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "app", "static", "face.js"), "utf8"), context);
  return { Face: window.CodeLearnFace, tracks, videos, cameras: () => cameras };
}

const make = (Face, extra = {}) => {
  const events = [];
  const presence = new Face.FacePresence({ intervalMs: 5, timeoutMs: 400, framesNeeded: 3, onFace: () => events.push("face"), onNoFace: () => events.push("noface"), onError: kind => events.push(`error:${kind}`), onStatus: () => {}, ...extra });
  return { presence, events };
};

test("a face seen in consecutive frames triggers exactly one greeting event and releases the camera", async () => {
  const { Face, tracks, videos } = load({ detections: [false, true, true, true, true, true] });
  const { presence, events } = make(Face);
  await presence.start();
  await wait(120);
  assert.deepEqual(events, ["face"]);
  assert.equal(tracks.every(track => track.stopped), true, "the camera must be released as soon as a face is found");
  assert.equal(videos[0].removed, true);
  assert.equal(presence.active, false);
});

test("a face that flickers is not enough: it must be seen in consecutive frames", async () => {
  const { Face } = load({ detections: [true, true, false, true, true, false, true, true, false] });
  const { presence, events } = make(Face, { timeoutMs: 150 });
  await presence.start();
  await wait(300);
  assert.deepEqual(events, ["noface"]);
});

test("no face before the timeout: the student is told, and the camera is released", async () => {
  const { Face, tracks } = load({ detections: [false] });
  const { presence, events } = make(Face, { timeoutMs: 80 });
  await presence.start();
  await wait(200);
  assert.deepEqual(events, ["noface"]);
  assert.equal(tracks.every(track => track.stopped), true);
});

test("permission denied, missing camera and other failures are reported distinctly and nothing keeps running", async () => {
  for (const [permission, expected] of [["NotAllowedError", "error:denied"], ["SecurityError", "error:denied"], ["NotFoundError", "error:no-camera"], ["AbortError", "error:failed"]]) {
    const { Face, cameras } = load({ permission });
    const { presence, events } = make(Face);
    await presence.start();
    assert.deepEqual(events, [expected], permission);
    assert.equal(presence.active, false);
    assert.equal(cameras(), 0);
  }
});

test("disabling the camera stops detection and never greets", async () => {
  const { Face, tracks } = load({ detections: [false] });
  const { presence, events } = make(Face, { timeoutMs: 5000 });
  await presence.start();
  await wait(30);
  presence.stop();
  await wait(100);
  assert.deepEqual(events, []);
  assert.equal(tracks.every(track => track.stopped), true);
});

test("starting twice opens only one camera, and stopping while permission is pending releases it", async () => {
  const { Face, cameras, tracks } = load({ detections: [false] });
  const { presence } = make(Face, { timeoutMs: 5000 });
  const first = presence.start();
  await presence.start();
  await first;
  assert.equal(cameras(), 1);
  presence.stop();
  const pending = make(Face).presence;
  const opening = pending.start();
  pending.stop();
  await opening;
  assert.equal(tracks.every(track => track.stopped), true, "a camera opened after stop() must be released");
});

test("the detector reports support only when a camera API exists", () => {
  const { Face } = load();
  assert.equal(Face.supported(), true);
});

test("switching the camera off while it is still starting is not reported as a failure", async () => {
  const { Face, tracks } = load({ detections: [false] });
  const events = [];
  const presence = new Face.FacePresence({ intervalMs: 5, timeoutMs: 5000, onFace: () => events.push("face"), onNoFace: () => events.push("noface"), onError: kind => events.push(`error:${kind}`), onStatus: () => {} });
  const starting = presence.start();
  await wait(0);
  presence.stop();
  await starting;
  await wait(60);
  assert.deepEqual(events, [], "a deliberate stop must stay silent");
  assert.equal(tracks.every(track => track.stopped), true);
});
