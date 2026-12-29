#!/usr/bin/env node
// Names a Mac allows and Windows doesn't. Run: node scripts/test-windows-names.js
const assert = require("node:assert");
const { localName } = require("../src/main/peer-transfer");

const cases = {
  "take 1: wide?.mov": "take 1_ wide_.mov",
  'a<b>c"d|e*f': "a_b_c_d_e_f",
  "trailing. ": "trailing__",
  CON: "_CON",
  "com1.txt": "_com1.txt",
  "console.log": "console.log",
  "Ünïcode clip.mxf": "Ünïcode clip.mxf",
};
for (const [from, to] of Object.entries(cases)) {
  assert.strictEqual(localName(from, "win32"), to, from);
  assert.strictEqual(localName(from, "darwin"), from);
}
console.log("PASS  Mac file names are made safe on Windows, and left alone on a Mac");
