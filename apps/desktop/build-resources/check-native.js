// electron-builder afterPack hook: refuse to produce a Mac app that is missing
// the native module behind direct machine transfers. Without this the build
// succeeds and the app only says so when someone opens the Machines window.

const fs = require("node:fs");
const path = require("node:path");

// electron-builder's Arch enum.
const ARCHS = { 1: ["x64"], 3: ["arm64"], 4: ["x64", "arm64"] };

exports.default = async function checkNative(context) {
  if (context.electronPlatformName !== "darwin") return;
  const resources = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    "Contents",
    "Resources",
  );
  for (const arch of ARCHS[context.arch] || []) {
    const dir = path.join(resources, "app.asar.unpacked", "node_modules", "@node-datachannel", `darwin-${arch}`);
    let files = [];
    try {
      files = fs.readdirSync(dir, { recursive: true });
    } catch {
      /* reported below */
    }
    if (!files.some((f) => String(f).endsWith(".node"))) {
      throw new Error(`The built app is missing @node-datachannel/darwin-${arch}. Run "pnpm install" in apps/desktop and build again.`);
    }
  }
};
