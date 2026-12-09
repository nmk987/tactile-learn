// Unit tests for the pure helpers of app/static/face-login.js (answer parsing). Run: node --test tests/test_face_login_ui.js
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const window = { addEventListener() {}, setTimeout, clearTimeout };
const context = vm.createContext({
  window, console, setTimeout, clearTimeout, Date, Promise, Element: class {}, SpeechSynthesisUtterance: class {},
  navigator: {}, sessionStorage: { getItem() { return null; }, removeItem() {} },
  document: { querySelector() { return null; }, addEventListener() {}, createElement() { return {}; }, head: { appendChild() {} } },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../app/static/face-login.js"), "utf8"), context);
const t = window.CodeLearnFaceLogin._test;

test("yes and no are understood, with 'no' winning inside one guess", () => {
  for (const ok of ["yes", "yeah", "yes please", "sure", "okay", "ok | yes"]) assert.equal(t.yesNo(ok), "yes", ok);
  for (const no of ["no", "nope", "no thanks", "do not", "not okay", "no | yes"]) assert.equal(t.yesNo(no), "no", no);
  for (const unclear of ["", "banana", "maybe"]) assert.equal(t.yesNo(unclear), "", unclear);
});

test("the page's own question is not taken as an answer", () => {
  assert.equal(t.yesNo("would you like me to create a new account please say yes or no"), "");
});

test("spoken names are cleaned", () => {
  assert.equal(t.cleanSpokenName("my name is ana maria | anna"), "Ana Maria");
  assert.equal(t.cleanSpokenName("it's ben"), "Ben");
  assert.equal(t.cleanSpokenName(""), "");
});

test("typed names are cleaned and limited", () => {
  assert.equal(t.cleanTypedName("  Ana   Maria Lopez  "), "Ana Maria");
  assert.equal(t.cleanTypedName("<b>Ravi</b>123"), "bRavib");
  assert.equal(t.cleanTypedName("   "), "");
  assert.equal(t.cleanTypedName("D'Souza-Rao"), "D'Souza-Rao");
});

test("button values map to name answers", () => {
  assert.equal(t.nameFromButton("name:Ana"), "Ana");
  assert.equal(t.nameFromButton("skip"), "");
  assert.equal(t.nameFromButton("create"), null);
  assert.equal(t.nameFromButton(null), null);
});
