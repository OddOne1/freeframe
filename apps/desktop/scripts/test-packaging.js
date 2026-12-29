#!/usr/bin/env node
// The native transfer module has to end up in the packaged app.
// Run: node scripts/test-packaging.js
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const checkNative = require("../build-resources/check-native").default;

const root = path.join(__dirname, "..");
const pkg = require("../package.json");

(async () => {
  // electron-builder only picks the binaries up as direct dependencies, so
  // their versions have to follow node-datachannel's by hand.
  for (const arch of ["arm64", "x64"]) {
    assert.strictEqual(pkg.optionalDependencies[`@node-datachannel/darwin-${arch}`], pkg.dependencies["node-datachannel"]);
    assert.ok(fs.existsSync(path.join(root, "node_modules", "@node-datachannel", `darwin-${arch}`)) || process.platform !== "darwin", `darwin-${arch} not installed`);
  }

  assert.strictEqual(pkg.optionalDependencies["@node-datachannel/win32-x64-msvc"], pkg.dependencies["node-datachannel"]);

  // Needed by node-datachannel itself; left out of the Windows build unless
  // it is a direct dependency.
  assert.ok(pkg.dependencies["detect-libc"], "detect-libc must be a direct dependency");

  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ff-pack-"));
  const context = (arch) => ({ electronPlatformName: "darwin", arch, appOutDir: out, packager: { appInfo: { productFilename: "App" } } });
  const add = (arch) => {
    const dir = path.join(out, "App.app", "Contents", "Resources", "app.asar.unpacked", "node_modules", "@node-datachannel", `darwin-${arch}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "node_datachannel.node"), "");
  };
  await assert.rejects(checkNative(context(3)), /darwin-arm64/);
  add("arm64");
  await checkNative(context(3));
  await assert.rejects(checkNative(context(4)), /darwin-x64/);
  add("x64");
  await checkNative(context(4));
  const win = { ...context(1), electronPlatformName: "win32" };
  await assert.rejects(checkNative(win), /win32-x64-msvc/);
  const winDir = path.join(out, "resources", "app.asar.unpacked", "node_modules", "@node-datachannel", "win32-x64-msvc");
  fs.mkdirSync(winDir, { recursive: true });
  fs.writeFileSync(path.join(winDir, "node_datachannel.node"), "");
  await checkNative(win);
  fs.rmSync(out, { recursive: true, force: true });
  console.log("PASS  the build fails without the native transfer module");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
