// electron-builder afterPack hook: refuse to produce an app that is missing
// the native module behind direct machine transfers. Without this the build
// succeeds and the app only says so when someone opens the Machines window.

const fs = require("node:fs");
const path = require("node:path");

// electron-builder's Arch enum.
const ARCHS = { 1: ["x64"], 3: ["arm64"], 4: ["x64", "arm64"] };

exports.default = async function checkNative(context) {
  const os = context.electronPlatformName;
  if (os !== "darwin" && os !== "win32") return;
  const resources = os === "darwin"
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  for (const arch of ARCHS[context.arch] || []) {
    const name = os === "darwin" ? `darwin-${arch}` : `win32-${arch}-msvc`;
    const dir = path.join(resources, "app.asar.unpacked", "node_modules", "@node-datachannel", name);
    let files = [];
    try {
      files = fs.readdirSync(dir, { recursive: true });
    } catch {
      /* reported below */
    }
    if (!files.some((f) => String(f).endsWith(".node"))) {
      throw new Error(`The built app is missing @node-datachannel/${name}. Run "pnpm install" in apps/desktop and build again.`);
    }
  }
};
