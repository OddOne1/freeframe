const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require("electron");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { listVolumes } = require("./volumes");
const { runCopyJob } = require("./copy-engine");
const presets = require("./presets");
const settings = require("./settings");
const journal = require("./job-journal");
const dailyOverview = require("./daily-overview");
const webview = require("./webview");
const { buildRelMapper, unknownTokens, folderPatternError, rendersNewFileNames, omitTokens, tokensIn } = require("./naming");
const { normalizeFilters, wantsFlatten } = require("./filters");
const { JobQueue } = require("./job-queue");
const { listAlgorithms, isSupported, DEFAULT_ALGORITHM } = require("./hashers");
const freeframe = require("./freeframe");
const { listFilesRecursive, hashFileOnDisk } = require("./copy-engine");
const hardening = require("./hardening");

const execFileAsync = promisify(execFile);

let mainWindow = null;
// The detached progress panel, when the user has popped it out (§18c).
let panelWindow = null;
// §61 — Settings is a real window now, not an in-page modal.
let settingsWindow = null;

// §18c replaced the single `activeJob` with a real queue. Jobs run
// concurrently when their chosen modes permit it; see job-queue.js for
// the rule. `activeJob` is gone -- anything that needs "is anything
// running" asks the queue.
let jobs = new JobQueue({
  run: (job) => job.payload.run(job),
  onChange: () => broadcastJobs(),
  onFinish: (job) => {
    writeJobLog(job).catch(() => {});
    // §72 — the same completion point, one write per finished job.
    recordDailyOverview(job).catch(() => {});
    // §87 — the journal existed to survive a job that never reached here.
    // It did, so the real log above is the permanent record and the
    // duplicate goes.
    //
    // ONLY for a job that actually completed. A cancelled or failed one
    // keeps its journal: "how far did we get" is the same question whether
    // the job was stopped deliberately or by a pulled cable, and a later
    // phase should not have to tell those apart. The in-memory handle is
    // released either way, or a long-lived app would hold every job it
    // ever ran.
    if (job.status === "done") journal.finishJournal(LOG_DIR(), job.id).catch(() => {});
    else journal.releaseJournal(job.id);
  },
});

// ── Transfer logs (§18c) ──────────────────────────────────────────────
//
// runCopyJob's summary already carries everything a log needs — per-file
// results, mismatches, errors, timing, the verification verdict — it was
// simply never written anywhere. Nothing in this app persisted a log
// before this.
//
// NOT ASC MHL. That is a separate, still-unbuilt XML checksum manifest
// meant to be re-verified by other tools (§1). This is a plain readable
// record of what one job did, for a human opening it afterwards.
const LOG_DIR = () => path.join(app.getPath("userData"), "logs");

// ── Process-wide guards (see hardening.js) ──────────────────────────────
// Installed before anything else can create a window or throw.
hardening.installCrashLogging(LOG_DIR);
hardening.installWebContentsGuards();
// The e2e harness drives the app over CDP and may run while a copy of the
// app is already open on the same Mac; it opts out of the single-instance
// rule, nothing else does.
const AUTOMATED = process.argv.some((a) => a.startsWith("--remote-debugging-port"));
const PRIMARY_INSTANCE = AUTOMATED || hardening.ensureSingleInstance(() => showMainWindow());

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else if (app.isReady()) {
    createWindow();
  }
}

function stampFor(ms) {
  const d = new Date(ms || Date.now());
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

/**
 * §103 — how a finalized block names itself in the log.
 *
 * A job written before §103 has no `mode`; it can only have been the
 * batched pass, since that was the only one there was.
 */
function finalizedModeLabel(fin) {
  const when = fin && fin.mode === "during" ? "during transfer" : "after transfer";
  return `Source & Destination verification — ${when}`;
}

/**
 * §84 — the transfer log, human-readable part first.
 *
 * "Open Log" calls shell.openPath(): this file IS the viewer, opened in
 * whatever macOS hands a .json to. So the order of the keys is the order
 * someone reads, and hashes and IDs at the top meant the answer to "did my
 * card copy, and what are the files called now" was several screens down.
 *
 * `readable` is a view, not new truth — every value in it is derived from
 * `technical`, which keeps everything the file carried before, unchanged.
 * Nothing was removed.
 *
 * Version bumped to 2: the two top-level keys this file used to have
 * (`job`, `summary`) both moved under `technical`, so anything reading
 * them by path breaks. A reader that checks the version now finds out,
 * rather than silently seeing undefined.
 */
function buildJobLog(job) {
  const technical = {
    job: {
      id: job.id,
      kind: job.kind,
      label: job.label,
      status: job.status,
      concurrencyMode: job.mode,
      source: job.sourceLabel,
      destinations: job.destPaths && job.destPaths.length ? job.destPaths : job.destLabels,
      createdAt: new Date(job.createdAt).toISOString(),
      startedAt: job.startedAt ? new Date(job.startedAt).toISOString() : null,
      finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
      durationMs: job.startedAt && job.finishedAt ? job.finishedAt - job.startedAt : null,
      error: job.error || null,
    },
    summary: job.summary || null,
  };

  const nodes = (job.summary && job.summary.nodes) || [];
  // Every file, per destination, source name beside the name it landed as.
  const files = [];
  for (const n of nodes) {
    for (const f of n.files || []) {
      const from = path.basename(f.file || "");
      // null when the write never happened — a file that errored before a
      // destination path existed. Reported as such rather than as a rename.
      const to = f.destPath ? path.basename(f.destPath) : null;
      files.push({
        destination: n.path,
        from,
        to,
        renamed: Boolean(to) && to !== from,
        verified: Boolean(f.ok),
        sourcePath: f.file,
        destPath: f.destPath || null,
      });
    }
  }

  const fin = (job.summary && job.summary.finalized) || null;
  // §105E — present only when this job continued an interrupted one.
  const resumed = (job.summary && job.summary.resumedFrom) || null;
  const failed = files.filter((f) => !f.verified);
  // A card is only safe to wipe if EVERY destination verified. Stated as a
  // sentence as well as a boolean, because the sentence is the reason
  // anyone opens this file.
  //
  // `failed.length === 0` is belt AND braces on top of the node statuses,
  // deliberately: a node reporting "verified" while one of its own files
  // reports ok:false should never be reachable, but if it ever is, this
  // line is the one that says "your footage is safe, erase the card". It
  // must not be able to contradict the list printed directly beneath it.
  const allVerified = nodes.length > 0
    && job.status === "done"
    && nodes.every((n) => n.status === "verified")
    && failed.length === 0
    // §86 — a finalized pass that ran and found a mismatch is the STRONGER
    // signal, so it has to be able to veto. It reads the source again from
    // disk; the live check could not tell a corrupted read from a good one
    // because both ends came from the same read. Not running is not a veto.
    && !(fin && !fin.skipped && !fin.ok);

  return {
    freeframeTransferLog: 2,
    readable: {
      job: job.label || job.id,
      status: job.status,
      source: job.sourceLabel,
      destinations: technical.job.destinations,
      finished: technical.job.finishedAt,
      safeToWipeCard: allVerified,
      verdict: allVerified
        ? "Every file was copied and verified on every destination. The card can be wiped."
        : "NOT every file verified — do not wipe the card. See notVerified below.",
      fileCount: files.length,
      renamedCount: files.filter((f) => f.renamed).length,
      // §212 — files deliberately NOT uploaded because FreeFrame has no type
      // for them (a camera sidecar like .mxfindex). Named here, in the file
      // someone opens to decide whether a card can be wiped, because these
      // files are NOT in the project: anyone treating this log as proof the
      // card is backed up has to be able to see what it does not cover.
      //
      // Note `safeToWipeCard` is already false for every upload — an upload
      // has `nodes: []`, so the verdict above never claims otherwise. This
      // block says which files additionally are not even on the server.
      skippedCount: ((job.summary && job.summary.skipped) || []).length,
      skipped: ((job.summary && job.summary.skipped) || []).map((x) => ({
        file: x.file,
        reason: x.reason,
        uploaded: false,
      })),
      // §86 — its own labelled line, never folded into the live numbers.
      // "42/42 verified" means nothing unless you can tell which pass and
      // which algorithm produced it.
      // §103 — the block names WHEN it ran. Someone comparing two job logs
      // has to be able to tell which setting was in force without going
      // back through Settings history, and the name alone does not say.
      //
      // §216 — `secondaryChecksum`, matching what Settings now calls it.
      // This key is USER-VISIBLE: `readable` is the half of the log a
      // person reads in "Open Log", so it has to use the same word as the
      // control that produced it. `technical.*` keeps every original name,
      // and so does every stored/settings identifier — see settings.html.
      secondaryChecksum: fin
        ? (fin.skipped
            ? `${finalizedModeLabel(fin)} — not run: ${fin.reason}.`
            : `${finalizedModeLabel(fin)} — ${fin.algorithmLabel}: `
              + `${fin.verified}/${fin.checked} verified`
              + (fin.mismatches.length ? `, ${fin.mismatches.length} MISMATCHED` : "")
              + (fin.errors.length ? `, ${fin.errors.length} error(s)` : "")
              + (fin.cancelled ? " (cancelled part-way)" : ""))
        : "Off",
      // §105E — a resumed job says so, and says how much it took on the
      // previous run's word.
      //
      // "Resumed" on its own is ambiguous about the thing that matters:
      // whether the files it skipped were re-verified or merely found. So
      // the check is named. A stat+size check is a real check and a weaker
      // one than a re-hash, and someone reading this log to decide whether
      // to wipe a card is entitled to know which they got.
      ...(resumed ? { resumedFrom: {
        previousJob: resumed.jobId,
        previousStarted: resumed.startedAt,
        originalStoppedAfter: resumed.stoppedAfter
          || "(the interrupted run recorded no completed file)",
        resumedFrom: resumed.resumedAt
          || "(nothing needed copying — every file was already in place)",
        skipped: `${resumed.skippedDestinations} destination file(s) were left in place`,
        howChecked: `Skipped files were confirmed by ${resumed.check} — NOT re-hashed. `
          + "A file rewritten since at exactly its original size would not be caught by "
          + "that; everything this run copied itself was verified normally.",
      } } : {}),
      // Listed first and separately, so a problem is not something you have
      // to notice by scanning a long list of successes.
      notVerified: failed.map((f) => ({ destination: f.destination, from: f.from, to: f.to })),
      files: files.map((f) => ({
        from: f.from, to: f.to, renamed: f.renamed,
        verified: f.verified, destination: f.destination,
      })),
    },
    technical,
  };
}

/**
 * §72 — fold one finished job into the daily overview.
 *
 * Shares `onFinish` with the transfer log because they answer different
 * questions about the same event: the log is this job, the overview is
 * this card's day. Best-effort on purpose — a copy that verified must not
 * be reported as failed because an aggregate file would not write.
 *
 * A card is identified by the number the naming card claimed (§71) when
 * there was one, and by its source folder name otherwise. A plain copy
 * still appears; it just has no number.
 */
async function recordDailyOverview(job) {
  if (job.status !== "done" || !job.summary) return;
  const s = job.summary;
  // An upload has verified nothing (§18-era wording, kept honest here):
  // its "verified" count is the upload call returning, not a re-read.
  const verified = s.uploadOnly
    ? false
    : Boolean(s.allVerified) && !s.mismatches?.length && !s.errors?.length;
  const { dayBoundary } = await settings.readSettings();
  await dailyOverview.recordJob({
    // Keyed by the source, labelled by the number — see foldJob for why
    // those cannot be the same thing once §71 claims a number per job.
    key: job.sourcePath || job.sourceLabel || job.label || "Unknown",
    label: job.cardNumber != null ? String(job.cardNumber) : (path.basename(job.sourceLabel || "") || job.label || "Unknown"),
    isNamedCard: job.cardNumber != null,
    completedAt: job.finishedAt || Date.now(),
    files: s.totalFiles || 0,
    bytes: s.copiedBytes || 0,
    verifiedFiles: s.fileCopiesVerified || 0,
    totalFileCopies: s.totalFileCopies || 0,
    verified,
  }, dayBoundary);
  broadcast("daily-overview:changed");
}

/**
 * Write one job's log. The copy under userData always happens; copies
 * beside the footage are best-effort.
 *
 * The destination copies go in a "FreeFrame Logs" subfolder rather than
 * loose in the destination root: the root is frequently a card offload
 * that someone later uses as a SOURCE, and a stray .json at its top level
 * would then be copied onward as if it were footage.
 */
async function writeJobLog(job) {
  if (job.status === "queued" || job.status === "running") return;

  const body = JSON.stringify(buildJobLog(job), null, 2);
  const name = `${stampFor(job.finishedAt)}_${(job.label || "transfer").replace(/[^\w.-]+/g, "_")}.json`;

  await fsp.mkdir(LOG_DIR(), { recursive: true });
  const local = path.join(LOG_DIR(), `${job.id}.json`);
  await fsp.writeFile(local, body, "utf8");
  job.logPath = local;
  broadcastJobs();

  for (const dest of job.destPaths || []) {
    if (!dest || dest.startsWith("freeframe://")) continue;
    try {
      const dir = path.join(dest, "FreeFrame Logs");
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, name), body, "utf8");
    } catch {
      // A full or read-only destination must not turn a completed copy
      // into a reported failure. The userData copy above already exists.
    }
  }
}

/** Every window that should see job state. The docked panel and the
 *  detached window render from the same broadcast, so they cannot
 *  disagree about what is running. */
function broadcastJobs() {
  const snapshot = jobs ? jobs.snapshot() : [];
  for (const w of [mainWindow, panelWindow]) {
    if (w && !w.isDestroyed()) w.webContents.send("jobs:changed", snapshot);
  }
}

/**
 * Which physical volume a path belongs to.
 *
 * The concurrency modes talk about sharing a *drive*, not a path, so
 * "/Volumes/CARD/DCIM" and "/Volumes/CARD" must resolve to the same key.
 * A FreeFrame project is its own key -- it isn't a mount, but two jobs
 * touching one project genuinely do share a target.
 *
 * `volumes` is passed in so one listVolumes() call serves a whole
 * enqueue; it shells out to diskutil and is far too slow to call per
 * path.
 */
function volumeKeyOf(p, volumes) {
  if (typeof p !== "string" || !p) return null;
  if (p.startsWith("freeframe://")) return p;
  let best = null;
  for (const v of volumes) {
    if (p === v.mountPoint || p.startsWith(v.mountPoint + path.sep)) {
      if (!best || v.mountPoint.length > best.length) best = v.mountPoint;
    }
  }
  // Not under /Volumes at all (a temp dir, the home folder) -- the boot
  // volume. Using "/" keeps those jobs sharing one key, which is true.
  return best || path.parse(p).root || p;
}

// ── Live volume detection ──
// Mounting or ejecting a disk fires several fs events in quick succession
// (the directory entry appearing, then metadata settling), so a raw watcher
// would push 3-5 refreshes for one physical action. Debounced to one.
const VOLUME_DEBOUNCE_MS = 300;
let volumeWatcher = null;
let volumeDebounce = null;

// Last known volume list, kept so that submitting a job doesn't have to
// wait on diskutil.
//
// This is not an optimisation. listVolumes() shells out to `diskutil`
// once per mounted volume, and a network share can make that take over a
// second. Deriving a job's concurrency keys from a fresh call meant the
// job did not exist -- not queued, not in the panel, not cancellable --
// for that whole window. Pressing Start and seeing nothing happen is
// exactly the failure the job panel was added to remove.
//
// Volume identity is also the slowest-changing thing in this app: it
// only changes when a drive is plugged in or ejected, which is precisely
// what the watcher below already notices.
let cachedVolumes = [];

async function volumesForKeys() {
  // Cold start only: the renderer populates this via volumes:list on
  // load, so in practice this await never happens for a real job.
  if (!cachedVolumes.length) {
    cachedVolumes = await listVolumes().catch(() => []);
  }
  return cachedVolumes;
}

function startVolumeWatcher() {
  if (volumeWatcher) return;
  try {
    volumeWatcher = fs.watch("/Volumes", () => {
      clearTimeout(volumeDebounce);
      volumeDebounce = setTimeout(() => {
        // Refresh the cache here rather than waiting for the renderer to
        // ask: a job submitted right after a drive is plugged in should
        // key off the drive that is actually there now.
        listVolumes().then((v) => { cachedVolumes = v; }).catch(() => {});
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("volumes:changed");
        }
      }, VOLUME_DEBOUNCE_MS);
    });
    // A watcher error (the directory going away, fd exhaustion) must not
    // take the app down — the manual Refresh button still works.
    volumeWatcher.on("error", () => {
      volumeWatcher = null;
    });
  } catch {
    volumeWatcher = null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 640,
    // §25a — the floor matches the launch size. Below this the header
    // pills and column-head buttons had nowhere to go, so the window could
    // be dragged into a state nothing was laid out for.
    minWidth: 960,
    minHeight: 640,
    title: "FreeFrame Desktop (name TBD)",
    webPreferences: {
      // Security baseline for a notarized, non-sandboxed distribution:
      // no direct Node access from the renderer, a preload contextBridge
      // is the only path in. Not optional — this app talks to real drives
      // and, later, the local network, so the renderer must never get a
      // raw Node/fs handle.
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));

  // A crashed or killed renderer used to leave a blank window with no way
  // back short of quitting. Transfers run in this process, not the
  // renderer, so reloading loses nothing: the page re-reads the job list
  // and picks the live progress back up.
  const win = mainWindow;
  win.webContents.on("render-process-gone", (_e, details) => {
    if (details.reason === "clean-exit" || win.isDestroyed()) return;
    setTimeout(() => { if (!win.isDestroyed()) win.webContents.reload(); }, 500);
  });
  win.on("closed", () => {
    // The embedded FreeFrame view belongs to this window; a window opened
    // later from the Dock must build its own rather than re-parent one
    // whose host is gone.
    webview.destroy();
    if (mainWindow === win) mainWindow = null;
  });
}

// ── Application menu ────────────────────────────────────────────────────
// Electron's default menu said "Electron", had no Settings item and its
// Help pointed at electronjs.org. This one keeps the standard Edit menu
// (copy/paste in text fields depend on it) and adds the app's own entries.
function buildAppMenu() {
  const isMac = process.platform === "darwin";
  const webAppUrl = () => freeframe.status().baseUrl.replace(/\/api\/?$/, "");
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Settings…", accelerator: "Cmd+,", click: () => openSettings() },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    }] : []),
    {
      label: "File",
      submenu: [
        { label: "Show Main Window", accelerator: "CmdOrCtrl+1", click: () => showMainWindow() },
        ...(isMac ? [] : [{ label: "Settings…", accelerator: "Ctrl+,", click: () => openSettings() }]),
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        ...(app.isPackaged ? [] : [{ type: "separator" }, { role: "reload" }, { role: "toggleDevTools" }]),
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Open FreeFrame in Browser", click: () => hardening.openExternalSafe(webAppUrl()) },
        { label: "Show Transfer Logs", click: async () => {
          const dir = LOG_DIR();
          await fsp.mkdir(dir, { recursive: true }).catch(() => {});
          shell.openPath(dir);
        } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// IPC: renderer asks for the current volume list, main process does the
// actual diskutil work and returns plain serializable data. Nothing here
// yet triggers macOS's removable-volume permission prompt on its own —
// that fires the first time this app actually reads file contents from a
// removable volume, not on directory listing/diskutil info.
ipcMain.handle("volumes:list", async () => {
  const v = await listVolumes();
  cachedVolumes = v;
  return v;
});

// Eject / disconnect. Finder makes the same distinction and users already
// have the vocabulary: physical media is "ejected", a network share is
// "disconnected", and the diskutil verbs differ accordingly.
//
// The internal refusal is enforced HERE, not just hidden in the UI.
// Unmounting the boot/data volume is never a sane action no matter what
// triggered the call, and a renderer bug (or a future caller) shouldn't be
// able to reach it.
ipcMain.handle("volumes:eject", async (_event, { mountPoint } = {}) => {
  if (typeof mountPoint !== "string" || !mountPoint.startsWith("/Volumes/")) {
    return { ok: false, error: "Refusing to eject a path outside /Volumes" };
  }

  // Ejecting mid-copy would corrupt the transfer. With a queue this can be
  // asked precisely -- is any live job touching THIS volume -- so a job
  // copying an unrelated card no longer blocks ejecting this one. That was
  // the old behaviour and it was needlessly broad: with several jobs in
  // flight it would have made eject useless.
  //
  // QUEUED jobs count, not just running ones. A queued job has already been
  // told which volumes it will read and write; ejecting one out from under
  // it means it starts later and immediately fails on a path that no longer
  // exists. From the user's side that is the same accident the guard exists
  // to prevent, and it is no less likely now that jobs can wait.
  const busy = [...jobs.running, ...jobs.queued].find(
    (j) => j.sourceKey === mountPoint || (j.destKeys || []).includes(mountPoint),
  );
  if (busy) {
    const verbing = busy.status === "queued" ? "is queued to copy" : "is still copying";
    return {
      ok: false,
      error: `A copy is in progress: "${busy.label}" ${verbing} to or from this volume — cancel it before ejecting.`,
    };
  }

  // The type is re-derived from the real volume list rather than taken from
  // the caller. Trusting the renderer's `type` meant a caller claiming
  // "removable" got `diskutil eject` genuinely run against the boot volume
  // — it failed only because macOS itself dissented, which is luck, not a
  // guard. Caught by the test that lies about the type on purpose.
  const known = (await listVolumes()).find((v) => v.mountPoint === mountPoint);
  if (!known) {
    return { ok: false, error: "That volume isn't mounted." };
  }
  if (known.type === "internal") {
    return { ok: false, error: "The internal system drive can't be ejected." };
  }

  const verb = known.type === "network" ? "unmount" : "eject";
  try {
    await execFileAsync("diskutil", [verb, mountPoint]);
    // No refresh pushed from here: the /Volumes watcher already fires when
    // the mount disappears, and duplicating it would double-refresh.
    return { ok: true, verb };
  } catch (err) {
    // diskutil's own stderr is the useful part -- "Unmount failed... because
    // it is in use" tells the user which app to quit. Swallowing it and
    // saying "eject failed" would waste their time.
    const detail = String(err.stderr || err.stdout || err.message || "").trim();
    return { ok: false, error: detail || `diskutil ${verb} failed` };
  }
});

// ── Naming presets (§10 / §18b) ──
// Local only: one JSON file in userData, no login, no server. Everything
// here is preferences-shaped, so a failure returns a value rather than
// throwing — a broken preferences file must never block a copy.
// §58 — app settings. Read on startup by the renderer to pre-select the
// per-job checksum picker; the per-job override is untouched.
ipcMain.handle("settings:get", async () => settings.readSettings());
ipcMain.handle("settings:set", async (_e, { patch } = {}) => {
  const next = await settings.writeSettings(patch || {});
  // The hide list is edited in the Settings window and applied by the main
  // window's Volumes column — two windows now, so this cannot stay a local
  // re-render.
  broadcast("settings:changed", next);
  return next;
});
ipcMain.handle("settings:open-logs", async () => {
  // The same directory job logs are written to (LOG_DIR), created first so
  // opening it before any job has run shows an empty folder rather than
  // failing silently.
  const dir = LOG_DIR();
  await fsp.mkdir(dir, { recursive: true });
  const error = await shell.openPath(dir);
  return { ok: !error, error: error || null, path: dir };
});

// ── Settings window (§61) ────────────────────────────────────────────────
//
// Settings used to be a modal inside index.html. It is a real BrowserWindow
// now, following the detached job panel's precedent exactly: its own HTML
// file, the same preload, singleton (focus rather than duplicate).
//
// Moving it out of the main window means a change made in one window has to
// reach the other, which a modal never had to do. Both stores broadcast to
// every window rather than the settings window telling the main window what
// to do — same shape as `jobs:changed`, and it keeps the settings window
// from needing any knowledge of what the main window does with the news.
function broadcast(channel, payload) {
  for (const w of [mainWindow, panelWindow, settingsWindow]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
  // Direct machine transfers follow the session and the visibility switch;
  // every sign-in/out and settings change already funnels through here.
  if ((channel === "account:changed" || channel === "settings:changed") && peers) peers.sync();
}

// ── Direct machine-to-machine transfers ──────────────────────────────────
// See peers-service.js. Created here, synced after the session loads.
const { createPeersService } = require("./peers-service");
let peers = null;

ipcMain.handle("settings:open", async (_e, { tab } = {}) => openSettings(tab));

function openSettings(tab) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    // Focusing an already-open window is not enough when the caller asked
    // for a specific section — "Manage presets…" has to land on the
    // presets tab whether or not the window was already up.
    if (tab) settingsWindow.webContents.send("settings:tab", tab);
    return { ok: true };
  }
  settingsWindow = new BrowserWindow({
    width: 780, height: 620,
    minWidth: 620, minHeight: 460,
    title: "Settings",
    // Deliberately NOT `parent: mainWindow`: the point of a real window is
    // that it sits beside the main one and can be moved independently. A
    // parented window is always on top of it, which is a modal with extra
    // steps.
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  settingsWindow.loadFile(path.join(__dirname, "..", "renderer", "settings.html"));
  if (tab) {
    settingsWindow.webContents.once("did-finish-load", () => {
      settingsWindow.webContents.send("settings:tab", tab);
    });
  }
  settingsWindow.on("closed", () => { settingsWindow = null; });
  return { ok: true };
}

// ── Embedded FreeFrame web view (§60b) ───────────────────────────────────

ipcMain.handle("webview:show", async (_e, { top } = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: "No window" };
  // The session is read fresh on every show, not cached at startup: the
  // access token is short-lived and deliberately never persisted, so a
  // cold launch has nothing to inject until webSession() mints one.
  const session = await freeframe.webSession();
  return webview.show(mainWindow, session, top);
});

ipcMain.handle("webview:hide", async () => webview.hide());
ipcMain.handle("webview:inset", async (_e, { top } = {}) => webview.setInset(top));
// §64 — Refresh on the FreeFrame page reloads the embedded app rather than
// re-listing drives the page is not showing.
ipcMain.handle("webview:reload", async () => webview.reload());
ipcMain.handle("app:info", async () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  logsPath: LOG_DIR(),
}));

ipcMain.handle("presets:list", async () => presets.list());
/**
 * §65c — is this folder pattern allowed? Exposed rather than reimplemented
 * in the renderer: the editor and the engine must refuse the same patterns
 * for the same reason, and two copies of one rule is the drift this project
 * keeps paying for (§30, §32, §61).
 */
ipcMain.handle("presets:validate-folder", async (_e, { folderTemplate } = {}) =>
  ({ error: folderPatternError(folderTemplate) }));

// ── Daily overview (§72) ─────────────────────────────────────────────────

/** Today's LOGICAL day, per the configured boundary. Computed in main so
 *  the panel, the reset and the export can never disagree about which day
 *  they are talking about. */
async function currentDayKey() {
  const { dayBoundary } = await settings.readSettings();
  return { dayKey: dailyOverview.dayKeyFor(Date.now(), dayBoundary), dayBoundary };
}

ipcMain.handle("daily:get", async () => {
  const { dayKey, dayBoundary } = await currentDayKey();
  return { dayBoundary, day: await dailyOverview.forDay(dayKey) };
});

ipcMain.handle("daily:reset", async () => {
  const { dayKey, dayBoundary } = await currentDayKey();
  const day = await dailyOverview.resetDay(dayKey);
  broadcast("daily-overview:changed");
  return { dayBoundary, day };
});

/** CSV into the same folder "Open Logs Folder" already opens (§72) —
 *  a second export location would be one more place to go looking. */
ipcMain.handle("daily:export", async () => {
  const { dayKey } = await currentDayKey();
  const day = await dailyOverview.forDay(dayKey);
  const dir = LOG_DIR();
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `daily-overview-${dayKey}.csv`);
  try {
    await fsp.writeFile(file, dailyOverview.toCsv(day), "utf8");
    return { ok: true, path: file, cards: day.cards.length };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

/** §71 — whether a job with this file pattern would rename anything. Same
 *  function copy:start uses for the §23d guard. */
ipcMain.handle("presets:renames-files", async (_e, { fileTemplate, disabled } = {}) =>
  ({ renames: rendersNewFileNames(fileTemplate, Array.isArray(disabled) ? disabled : []) }));

ipcMain.handle("presets:save", async (_e, { preset } = {}) => {
  const out = await presets.save(preset || {});
  broadcast("presets:changed");
  return out;
});
ipcMain.handle("presets:delete", async (_e, { id } = {}) => {
  const out = await presets.remove(id);
  broadcast("presets:changed");
  return out;
});

// §22h — the source counter. Claimed when a source is assigned, so the
// number identifies the card rather than the job: cancelling or re-running
// must not advance it, and adding a second card must.
ipcMain.handle("presets:bump-source-counter", async () => presets.bumpSourceCounter());
ipcMain.handle("presets:set-source-counter", async (_e, { value } = {}) => {
  const out = await presets.setSourceCounter(value);
  broadcast("presets:changed");
  return out;
});

/**
 * Preview what a template will produce, for the editor's live example.
 *
 * Rendered by the same code the copy will use rather than a
 * lookalike — a preview that agrees with a separate implementation is
 * worse than no preview, because it builds confidence in the wrong thing.
 */
/** §81 — the built-ins that make a Date row worth showing, and the ones
 *  that make a Time row worth showing. Case matters: {MM} is the month,
 *  {mm} is minutes (§65). */
const DATE_TOKENS = new Set(["date", "YYYY", "YY", "MM", "DD"]);
const TIME_TOKENS = new Set(["hh", "mm"]);

/**
 * §78 — the date a job renders its date tokens from.
 *
 * The renderer is the untrusted side of this boundary (see the note at the
 * real job's own call), and this ends up in folder names on someone's
 * drive. Anything unparseable falls back to the live clock rather than
 * throwing: a job refusing to start because a date field held junk would be
 * a worse failure than simply using today, which is what every job did
 * before this existed.
 */
function resolveNow(raw) {
  if (raw == null || raw === "") return new Date();
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

ipcMain.handle("presets:preview", async (_e, { folderTemplate, fileTemplate, values, sourceLabel, disabled, autoSuffix, dateOverride } = {}) => {
  try {
    // §22g — the preview has to show what a disabled field actually does
    // to the name, or the panel would promise something the job won't do.
    const off = Array.isArray(disabled) ? disabled : [];
    const folderTpl = omitTokens(folderTemplate, off);
    const fileTpl = omitTokens(fileTemplate, off);
    // §77/§78 — the preview runs the same mapper the job will, with the
    // same suffix rule and the same clock. A preview that agrees with a
    // different configuration than the job is the failure this handler's
    // own header warns about, just one level further in.
    const suffix = presets.normalizeAutoSuffix(autoSuffix);
    const mapper = buildRelMapper({
      folderTemplate: folderTpl,
      fileTemplate: fileTpl,
      values: values || {},
      sourceLabel: sourceLabel || "/Volumes/A001",
      autoSuffixSource: suffix.source,
      autoSuffixPosition: suffix.position,
      now: resolveNow(dateOverride),
    });
    const sample = "DCIM/100MEDIA/CLIP0001.MOV";
    const result = mapper ? mapper(sample) : sample;

    // §65.8 — two scoped previews instead of one full path. The old preview
    // showed `DCIM/100MEDIA/` in the middle, which is the source's own
    // subtree: preserved by design, not produced by either template, and
    // confirmed confusing to read as though the pattern had made it.
    //
    // Rendered by walking the same mapper's own output rather than
    // re-implementing the templates here, so the preview cannot disagree
    // with what the copy will do.
    // Derived by stripping the preserved subtree off the mapper's own
    // output, NOT by re-rendering the template here — a preview computed by
    // a second implementation is worse than none, because it builds
    // confidence in the wrong thing.
    const fileOut = path.basename(result);
    const keptDir = path.dirname(sample);            // "DCIM/100MEDIA"
    let folderOut = path.dirname(result);
    if (folderOut === ".") folderOut = "";
    if (keptDir !== "." && folderOut.endsWith(keptDir)) {
      folderOut = folderOut.slice(0, folderOut.length - keptDir.length).replace(/\/+$/, "");
    }
    return {
      ok: true,
      sample,
      result,
      folder: folderOut,
      file: fileOut,
      // Whether the file name carries a suffix the user did not write
      // (§65.5/.9), so the preview can mark it rather than let it surprise.
      autoCounter: Boolean(mapper && mapper.autoCounter),
      // §81 — which kinds of token the patterns actually use, so the
      // renderer can hide the Date and Time rows for a preset that renders
      // neither. Answered here because tokensIn() lives here; a regex in
      // the renderer would be a second implementation of the tokenizer,
      // and the two would drift the first time the syntax changed.
      //
      // Read off the STRIPPED templates, which is what actually renders.
      usesDate: [folderTpl, fileTpl].some((t) => tokensIn(t).some((k) => DATE_TOKENS.has(k))),
      usesTime: [folderTpl, fileTpl].some((t) => tokensIn(t).some((k) => TIME_TOKENS.has(k))),
      // §77 — WHAT that suffix is and WHERE it sits, reported rather than
      // left for the renderer to find with a regex. It used to look for
      // four digits at the end, which stops matching the moment the suffix
      // is a filename or moves to the front: the amber marking would
      // silently disappear and auto-inserted text would blend in as though
      // the user had written it.
      autoSuffix: mapper && mapper.autoCounter
        ? { source: suffix.source, position: suffix.position,
            value: suffix.source === "filename"
              ? path.basename(sample, path.extname(sample))
              : "0001" }
        : null,
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// Checksum algorithms + their explainer text, for the picker.
ipcMain.handle("checksum:algorithms", async () => ({
  algorithms: listAlgorithms(),
  default: DEFAULT_ALGORITHM,
}));

// ── FreeFrame account ──
// The renderer never receives a token. It asks main to act, exactly like
// volumes and copying, so a compromised renderer can't exfiltrate the
// credential.
ipcMain.handle("freeframe:login", async (_e, { email, password, baseUrl } = {}) => {
  if (typeof email !== "string" || typeof password !== "string") {
    return { ok: false, error: "Email and password are required" };
  }
  try {
    const res = await freeframe.login({ email, password, baseUrl });
    // §64 — login moved into the Settings window, so the main window can no
    // longer learn about it by having run the form itself.
    if (res && res.ok) broadcast("account:changed", freeframe.status());
    return res;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// Email sign-in code: the web login's password-less path. The result has
// the same shape as freeframe:login's, 2FA challenge included.
ipcMain.handle("freeframe:send-login-code", async (_e, { email, baseUrl } = {}) => {
  if (typeof email !== "string" || !email.trim()) return { ok: false, error: "Enter your email address" };
  try {
    return await freeframe.sendLoginCode({ email: email.trim(), baseUrl });
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
ipcMain.handle("freeframe:login-with-code", async (_e, { email, code } = {}) => {
  if (typeof email !== "string" || typeof code !== "string") {
    return { ok: false, error: "Email and code are required" };
  }
  try {
    const res = await freeframe.loginWithCode({ email: email.trim(), code: code.trim() });
    if (res && res.ok && !res.requiresTwoFactor) broadcast("account:changed", freeframe.status());
    return res;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// The server ended the session (password or 2FA changed elsewhere, account
// deactivated). Every window re-renders as signed out, with the reason, and
// the embedded web page holding that same dead session goes too.
freeframe.setOnSessionEnded(() => {
  webview.destroy();
  broadcast("account:changed", freeframe.status());
});

// ── Two-factor (§198) ────────────────────────────────────────────────────
//
// Thin wrappers, same shape as freeframe:login above: the client module
// owns the protocol and the session, this layer only carries the result
// across the contextBridge. `account:changed` is broadcast by whichever of
// these actually CHANGES what freeframe.status() reports — a sign-in the
// main window did not run (§64's reason for that broadcast existing), and
// an enrolment or a disable, which change the user object the account tab
// renders from.

ipcMain.handle("freeframe:2fa-verify-login", async (_e, { pendingToken, code } = {}) => {
  if (typeof pendingToken !== "string" || typeof code !== "string") {
    return { ok: false, error: "A pending session and a code are required" };
  }
  try {
    const res = await freeframe.verifyTwoFactorLogin({ pendingToken, code });
    if (res && res.ok) broadcast("account:changed", freeframe.status());
    return res;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("freeframe:2fa-send-email-fallback", async (_e, { pendingToken } = {}) => {
  try {
    return await freeframe.sendTwoFactorEmailFallback({ pendingToken });
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("freeframe:2fa-send-reauth-code", async (_e, { force } = {}) => {
  try {
    return await freeframe.sendTwoFactorReauthCode({ force });
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("freeframe:2fa-setup", async (_e, { pendingToken, method, reauthCode } = {}) => {
  try {
    return await freeframe.setupTwoFactor({ pendingToken, method, reauthCode });
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("freeframe:2fa-confirm-setup", async (_e, { pendingToken, code } = {}) => {
  if (typeof code !== "string") return { ok: false, error: "A code is required" };
  try {
    const res = await freeframe.confirmTwoFactorSetup({ pendingToken, code });
    // Both cases change status(): one completes a login, the other flips
    // this user's two_factor_enabled.
    if (res && res.ok) broadcast("account:changed", freeframe.status());
    return res;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("freeframe:2fa-disable", async (_e, { code } = {}) => {
  if (typeof code !== "string") return { ok: false, error: "A code is required" };
  try {
    const res = await freeframe.disableTwoFactor({ code });
    if (res && res.ok) broadcast("account:changed", freeframe.status());
    return res;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle("freeframe:2fa-regenerate-backup-codes", async (_e, { code } = {}) => {
  if (typeof code !== "string") return { ok: false, error: "A code is required" };
  try {
    // No broadcast: new backup codes change nothing status() reports.
    return await freeframe.regenerateBackupCodes({ code });
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// Logging out of the desktop app also destroys the embedded web view —
// see webview.js's destroy() for why this direction is synced and the
// other deliberately is not.
ipcMain.handle("freeframe:logout", async () => {
  webview.destroy();
  await freeframe.clearSession();
  const st = freeframe.status();
  broadcast("account:changed", st);
  return st;
});
ipcMain.handle("freeframe:status", async () => freeframe.status());

ipcMain.handle("freeframe:projects", async () => {
  try { return { ok: true, projects: await freeframe.listProjects() }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

ipcMain.handle("freeframe:folder-tree", async (_e, { projectId } = {}) => {
  try { return { ok: true, tree: await freeframe.folderTree(projectId) }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

// Item 3 — what a project actually contains, for the UI to show before a
// pull is started. The copy job builds its own manifest from the same
// endpoint; this is purely so "12 assets, 4.1 GB" can be shown up front
// rather than only discovered once the job is running.
ipcMain.handle("freeframe:list-assets", async (_e, { projectId, folderId, recursive } = {}) => {
  try {
    const files = await freeframeSourceFiles(projectId, folderId, recursive !== false);
    return {
      ok: true,
      files,
      totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      skipped: files.__skipped || [],
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

/**
 * Flatten a project (or one folder in it) into the {rel, size} manifest the
 * copy engine wants.
 *
 * The open question this item started with — "is there a flat 'list the
 * assets in this folder' endpoint?" — resolved to yes, with no backend
 * change needed: GET /projects/{id}/assets takes folder_id and recursive,
 * and returns each asset's filename, byte size and processing status in one
 * response (apps/api/routers/assets.py).
 */
async function freeframeSourceFiles(projectId, folderId, recursive) {
  if (!projectId) throw new Error("A project is required");
  const assets = await freeframe.listAssets(projectId, { folderId, recursive });

  const files = [];
  const skipped = [];
  const usedNames = new Set();

  for (const asset of assets || []) {
    const version = asset.latest_version;
    const media = version && version.files && version.files[0];

    // A version still transcoding has no downloadable original yet — the
    // stream endpoint returns 409 for it. Skipping it up front with a
    // reason beats a mid-job error per file.
    if (!media) { skipped.push({ name: asset.name, reason: "no file yet" }); continue; }
    if (version.processing_status && version.processing_status !== "ready") {
      skipped.push({ name: asset.name, reason: `still ${version.processing_status}` });
      continue;
    }

    // `?download=true` only resolves to the original upload for VIDEO.
    // get_stream_url's other branch (apps/api/routers/assets.py:376-380)
    // uses `s3_key_processed or s3_key_raw` even when download=true, so an
    // image or audio asset that has been processed serves the derivative —
    // a re-encoded JPEG, a compressed audio proxy — while
    // `file_size_bytes` still describes the original. Measured against the
    // live API: a 38.5 MB WAV came back as 1.2 MB, a 260 KB JPEG as 274 KB.
    //
    // Skipped with a reason rather than pulled. An offload tool that
    // quietly substitutes a proxy for the master, and reports success
    // because the proxy downloaded intact, is worse than one that says it
    // couldn't get the original. Lifting this needs a backend change — see
    // the note in README.md; nothing here can work around it, because the
    // original's bytes are simply not reachable through this endpoint.
    if (asset.asset_type !== "video" && media.s3_key_processed) {
      skipped.push({
        name: asset.name,
        reason: `only a processed derivative is downloadable for ${asset.asset_type} — the original isn't reachable via /stream?download=true`,
      });
      continue;
    }

    // Names come from other users' uploads, and land in path.join() against
    // a real destination root. A "../" in one would write outside the
    // destination entirely, so the name is reduced to its basename.
    let rel = path.basename(media.original_filename || asset.name || String(asset.id));
    if (!rel || rel === "." || rel === "..") rel = String(asset.id);

    // Two assets in one project may legitimately share a filename (a folder
    // structure is flattened by `recursive`). Silently letting the second
    // overwrite the first would lose footage and still report success.
    if (usedNames.has(rel)) {
      const ext = path.extname(rel);
      rel = `${path.basename(rel, ext)}-${String(asset.id).slice(0, 8)}${ext}`;
    }
    usedNames.add(rel);

    files.push({ rel, size: media.file_size_bytes || 0, assetId: asset.id });
  }

  files.__skipped = skipped;
  return files;
}

/**
 * The FreeFrame source provider handed to copy-engine.
 *
 * Built here rather than in copy-engine.js on purpose: it needs the API
 * client, which imports electron, and the engine is deliberately plain Node
 * so scripts/test-copy.js can drive it without booting a window.
 */
function freeframeSource(projectId, folderId) {
  let manifest = null;
  return {
    kind: "freeframe",
    label: `freeframe://${projectId}`,
    root: null,
    // Assets that exist but couldn't be pulled, with the reason. Read off
    // the provider after the job so the summary can say so — a job that
    // silently returns 3 of 5 files and calls itself verified is exactly
    // the outcome this app is supposed to make impossible.
    skipped: [],
    list: async function () {
      manifest = await freeframeSourceFiles(projectId, folderId, true);
      this.skipped = manifest.__skipped || [];
      return manifest.map((f) => ({ rel: f.rel, size: f.size }));
    },
    open: async (rel) => {
      const entry = (manifest || []).find((f) => f.rel === rel);
      if (!entry) throw new Error(`No asset for ${rel}`);
      return freeframe.openAssetStream(entry.assetId);
    },
  };
}

// Upload a whole source tree into a project as a destination.
//
// Deliberately NOT routed through runCopyJob: that engine is pure
// filesystem and electron-free by design, and a project isn't a path. It
// also can't be a cascade parent -- reading files back down from FreeFrame
// is explicitly out of scope for this pass, so nothing can copy *from* a
// project.
/**
 * §97A / §105B — the interrupted jobs a resume could continue.
 *
 * Every journal on disk still marked running. A journal is only left
 * behind when a job did NOT finish cleanly — finishJournal removes it —
 * so anything here died mid-flight, whether by crash or by cancel.
 *
 * §105B widened this from uploads to local copies. A crashed copy's
 * journal was invisible to every reader: it was written, then never
 * offered, never resumed and never cleaned up, so it sat on disk
 * accumulating forever.
 *
 * DOWNLOADS ARE DELIBERATELY EXCLUDED. A project-source job (`kind:
 * "download"`) is journaled like any other, but resuming one needs the
 * source folder id inside the project, which the journal does not record
 * — reconstructing it from `freeframe://<id>` alone would silently resume
 * against the whole project instead of the folder that was chosen. That
 * is §87 Phase 3's territory, and offering a resume that quietly changed
 * the job's source would be worse than not offering one.
 */
const RESUMABLE_KINDS = new Set(["upload", "copy"]);

async function interruptedJournals() {
  const out = [];
  let names = [];
  try {
    names = (await fsp.readdir(LOG_DIR())).filter((n) => n.endsWith(".journal.json"));
  } catch {
    return out;   // no logs directory yet is not an error
  }
  for (const n of names) {
    const doc = await journal.readJournal(LOG_DIR(), n.replace(/\.journal\.json$/, ""));
    if (doc && RESUMABLE_KINDS.has(doc.kind) && doc.status === "running") out.push(doc);
  }
  return out;
}

ipcMain.handle("freeframe:interrupted-uploads", async () => {
  const docs = await interruptedJournals();
  // A serializable summary, not the whole journal: the renderer decides
  // whether to resume, it does not need the per-file record to do that.
  return docs.map((d) => ({
    jobId: d.jobId,
    label: d.label,
    projectId: d.projectId || null,
    // §87 Phase 2 — needed to RESUME, not just to describe: a resumed job
    // goes where the original was going, which is the journal's own
    // destination rather than whatever is selected in the UI now.
    folderId: d.folderId || null,
    sourcePath: d.sourcePath || null,
    // …and to MATCH: an upload of individually-picked files has no
    // sourcePath at all, so without this such a job could never be
    // recognised on reselection.
    sourceFiles: Array.isArray(d.sourceFiles) ? d.sourceFiles : null,
    startedAt: d.startedAt,
    uploadedCount: journal.uploadedAssetIds(d).length,
    fileCount: (d.files || []).length,
    // §105B — which kind this is, so the prompt can say what actually
    // happened rather than describing every interrupted job as an upload.
    kind: d.kind || null,
    // …and what a COPY needs to restart: its destination topology (not
    // just paths — see the note in job-journal.js) and the naming state
    // that produced the names already sitting on those destinations.
    //
    // A journal written before §105B has no `nodes` at all. With exactly
    // ONE destination the topology is not actually ambiguous — one root
    // node, no cascade possible — so it is reconstructed rather than
    // written off, which is what makes an already-interrupted job on a
    // real machine resumable instead of merely visible.
    //
    // With several, it stays null on purpose: parallel and cascaded are
    // indistinguishable from a flat path list, and guessing "parallel"
    // would have every leg read the card instead of its parent — a
    // different job than the one being continued.
    nodes: Array.isArray(d.nodes) && d.nodes.length
      ? d.nodes
      : (Array.isArray(d.destPaths) && d.destPaths.length === 1
          ? [{ id: "resume-root", path: d.destPaths[0], parentId: null }]
          : null),
    naming: d.naming || null,
    // Reused rather than re-read from Settings: a resumed job should hash
    // the way the run it continues hashed, not the way the app is
    // configured now.
    algorithm: d.algorithm || null,
    // How much of a copy was already done. uploadedCount is asset-based
    // and reads 0 for a copy, which would tell someone nothing.
    verifiedCount: (d.files || []).filter((f) => f && f.ok === true).length,
    // §105A — parked by the user. The blocking modal must skip these; the
    // notification bell exists precisely to list them.
    hiddenFromPrompt: d.hiddenFromPrompt === true,
    // §213 — the user had PAUSED this job when the app stopped. Automatic
    // resume must not start it running: that would undo a deliberate stop
    // without anyone asking. It is still offered, and still resumable.
    paused: d.paused === true,
    // §213 — files that were mid-upload, as opposed to files that had
    // finished. A journal with one of these can continue PART-wise, which
    // is the difference between re-sending 17 GiB and re-sending 80.
    partialFiles: Object.keys((d.sessions && typeof d.sessions === "object") ? d.sessions : {}),
  }));
});

/**
 * §105A — "Not now": keep the journal, stop the modal.
 *
 * Deliberately NOT a discard. The job is still resumable and the files it
 * already copied are still there; what the user declined was being asked
 * about it right now. Discard is the bell's own action, and it deletes.
 */
ipcMain.handle("freeframe:hide-interrupted", async (_e, { jobId, hidden } = {}) => {
  if (typeof jobId !== "string" || !jobId) return { ok: false };
  return { ok: await journal.setHiddenFromPrompt(LOG_DIR(), jobId, hidden !== false) };
});

/**
 * §87 Phase 2 — the user declined to resume this one.
 *
 * Its own verb: finishJournal means the job completed, releaseJournal only
 * drops an in-memory handle. Without this, a declined journal would prompt
 * again at every launch forever.
 *
 * §105B — serves local copies too, with no change needed: discardJournal
 * deletes by job id and has never known or cared what kind of job wrote
 * it. Only this channel's NAME still says "upload"; renaming it would
 * ripple through preload, the renderer and several harnesses to rename a
 * string, so it is recorded here instead.
 */
ipcMain.handle("freeframe:discard-interrupted-upload", async (_e, { jobId } = {}) => {
  if (typeof jobId !== "string" || !jobId) return { ok: false };
  return { ok: await journal.discardJournal(LOG_DIR(), jobId) };
});

ipcMain.handle("freeframe:upload", async (event, { sourcePath, sourceFiles, projectId, folderId, concurrencyMode, resumeJobId, startPaused } = {}) => {
  let pickedFiles = Array.isArray(sourceFiles) ? sourceFiles.filter((p) => typeof p === "string" && p) : [];
  if ((typeof sourcePath !== "string" && !pickedFiles.length) || !projectId) {
    throw new Error("Source and project are required");
  }

  // §212 — a sourcePath that is a FILE, not a directory.
  //
  // The renderer collapses a single-file selection into `setSource(files[0])`
  // (index.html ~L1710), so `sourcePath` becomes the file's own path. The
  // upload path then ran `listFilesRecursive` on it and died in 127 ms with
  // `ENOTDIR: not a directory, scandir '<the file>'`.
  //
  // Fixed HERE rather than in the renderer so every caller is covered at
  // once: drag-and-drop, the native picker, and a journal resume of an older
  // job that stored a file path. `copy-engine.js` has had the same guard for
  // local copies all along (~L625); this is the upload side of it.
  if (!pickedFiles.length && typeof sourcePath === "string") {
    let st;
    try {
      st = await fsp.stat(sourcePath);
    } catch (err) {
      // A path that does not exist must say so plainly rather than surface
      // as a scandir errno later.
      throw new Error(`Cannot read "${sourcePath}": ${String(err && err.message || err)}`);
    }
    if (!st.isDirectory()) pickedFiles = [sourcePath];
  }

  // §97A — resuming means starting the SAME job again with the previous
  // attempt's journal in hand. Nothing about the job's inputs changes;
  // what changes is that files the server confirms it already has are
  // not sent a second time.
  //
  // Read here, before the job is queued, so a missing or corrupt journal
  // simply means "no resume" — the job runs as a normal, complete upload
  // rather than failing.
  const resumeFrom = resumeJobId
    ? await journal.readJournal(LOG_DIR(), resumeJobId)
    : null;

  // Uploads share the queue with local copies (§18c: "one unified list"
  // covering every job type), so a card offloading to a RAID and one
  // uploading to a project are scheduled against each other by the same
  // rule rather than each pretending it's the only thing happening.
  const volumes = await volumesForKeys();
  const { settled } = jobs.add({
    id: crypto.randomUUID(),
    kind: "upload",
    mode: concurrencyMode,
    label: path.basename(sourcePath || pickedFiles[0] || "Upload") || "Upload",
    sourceLabel: sourcePath || `${pickedFiles.length} files`,
    destLabels: [`FreeFrame project`],
    sourceKey: volumeKeyOf(sourcePath || pickedFiles[0], volumes),
    destKeys: [`freeframe://${projectId}`],
    payload: { run: (self) => runUpload(self) },
  });

  const result = await settled;
  if (result && result.failed) throw new Error(result.error);
  return result;

  async function runUpload(self) {
  let cancelled = false;
  // §98 — the same pause machinery §95 built for local copies, rebuilt
  // here rather than shared.
  //
  // §95's version lives inside runCopyJob's own payload.run closure, which
  // is a different function; there is no state between the two today, and
  // hoisting one out to be shared is a larger refactor than making Pause
  // work. The cost is two copies of an eight-line pattern, which is a real
  // cost — if a third job kind ever needs it, extract then.
  //
  // Pause was ALWAYS offered on upload rows: panel.js gates the button on
  // status alone, never on kind. It simply did nothing, because
  // JobQueue.pause() returns false when _pause is missing and says so to
  // nobody.
  //
  // §213 — the pause flag now does two further things.
  //
  // It is PERSISTED to the journal, so a job paused and then quit comes
  // back paused rather than silently continuing something somebody
  // deliberately stopped. And it is handed to `uploadFile`, which checks
  // it before claiming each next PART — before §213 it was only read
  // between FILES, so pressing Pause during a 100 GB file did nothing at
  // all for however many hours that file had left.
  let paused = startPaused === true;
  let resumeWaiters = [];
  const wake = () => { const w = resumeWaiters; resumeWaiters = []; for (const r of w) r(); };
  const waitIfPaused = () => (paused ? new Promise((res) => { resumeWaiters.push(res); }) : Promise.resolve());
  self._pause = () => {
    paused = true;
    journal.setPaused(LOG_DIR(), self.id, true).catch(() => {});
  };
  self._resume = () => {
    paused = false;
    journal.setPaused(LOG_DIR(), self.id, false).catch(() => {});
    wake();
  };

  /**
   * §213 — an expired login parks the upload instead of failing it.
   *
   * `apiRequest` already refreshes once per call; this is the case where
   * that refresh ITSELF fails — the tunnel is down, or the refresh token
   * was rejected and the session cleared. The file is still on disk and
   * its parts are still in the bucket, so the only wrong move is to throw
   * the upload away. Retried every 5s rather than event-driven because a
   * sign-in can happen in a different window, and polling a function call
   * is cheaper than a second notification path between them.
   */
  async function waitForSignIn() {
    for (;;) {
      if (cancelled) throw new Error("Upload cancelled");
      try {
        if (await freeframe.refreshAccessToken()) return;
      } catch { /* unreachable server — same answer: wait */ }
      send({ phase: "auth-wait", file: null });
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  // §212 — one controller for the whole job, handed to whichever file is
  // uploading. Cancel aborts the in-flight part PUTs instead of waiting for
  // the current file to finish, which on a 100 GB file meant hours.
  const cancelSignal = new AbortController();
  self._cancel = () => {
    cancelled = true;
    cancelSignal.abort();
    // Cancel always wins. A paused upload is parked in waitIfPaused; the
    // flag alone would never be read and the job would sit forever.
    paused = false;
    journal.setPaused(LOG_DIR(), self.id, false).catch(() => {});
    wake();
  };
  const send = (p) => {
    // The enriched object, so the docked footer gets the same speed/ETA the
    // jobs panel does rather than a second, differently-computed one (§58).
    const enriched = jobs.updateProgress(self.id, p) || p;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("copy:progress", enriched);
  };
  const startedAt = Date.now();

  try {
    // Either a directory to walk, or a set of individually-chosen files.
    // `fullPath` is what maps a display name back to bytes on disk in
    // both cases, so the loop below doesn't care which it was.
    const fullPath = new Map();
    let rel;
    if (pickedFiles.length) {
      rel = pickedFiles.map((f) => path.basename(f));
      pickedFiles.forEach((f, i) => fullPath.set(rel[i], f));
    } else {
      rel = await listFilesRecursive(sourcePath);
      for (const r of rel) fullPath.set(r, path.join(sourcePath, r));
    }

    // §212 — a file with no recognised type is SKIPPED, not failed.
    //
    // The real job reported `Unrecognised file type ".mxfindex"` as an ERROR.
    // That file is a camera sidecar sitting next to a real clip; it is not
    // something the user did wrong and not something FreeFrame can store, so
    // counting it as a failure made a successful 975-file upload look broken.
    //
    // Decided BEFORE sizing so skipped bytes are outside totalBytes and
    // totalFiles: a progress bar that includes files nobody will ever upload
    // cannot reach 100%, which is its own false signal.
    //
    // The rule is "no recognised type", never a hardcoded list of sidecar
    // extensions — a list would be wrong the first time a camera invents a
    // new one, and mimeForFilename already owns this question.
    const skipped = [];
    const uploadable = [];
    for (const r of rel) {
      if (!freeframe.mimeForFilename(path.basename(r))) {
        skipped.push({
          file: r,
          reason: `Unrecognised file type "${path.extname(r) || r}" — not something FreeFrame can store`,
        });
      } else {
        uploadable.push(r);
      }
    }

    let totalBytes = 0;
    const sizes = new Map();
    for (const r of uploadable) {
      const st = await fsp.stat(fullPath.get(r));
      sizes.set(r, st.size);
      totalBytes += st.size;
    }

    send({
      phase: "start", totalFiles: uploadable.length, totalBytes, legCount: 1, nodes: [],
      skippedFiles: skipped.length,
      // §213 — visible on the row for the whole job. A resumed upload that
      // starts at 18% and says nothing about why looks like a broken one.
      resumeNote: resumeFrom
        ? (startPaused === true
            ? "resumed (paused — press Resume to continue)"
            : "resuming an interrupted upload")
        : null,
    });

    // §97A — the journal, now covering uploads too. Same file, same
    // crash-survival guarantee already trusted for local copies; it simply
    // never reached this path before.
    // sourceFiles is recorded too: an upload from individually-picked
    // files has no sourcePath at all, and a resume needs to know what the
    // job was over.
    await journal.startJournal(LOG_DIR(), self, {
      projectId,
      folderId: folderId || null,
      sourceFiles: pickedFiles.length ? [...pickedFiles] : null,
    }).catch(() => {});

    // §97A — what a RESUMED job may skip.
    //
    // `resumeFrom` is a journal left behind by a job that died mid-upload.
    // Its claims are a starting point, never the answer: an asset it says
    // uploaded may since have been deleted, and re-uploading a file that
    // is already there is a far smaller harm than silently omitting one
    // that is not. So the server is asked, once, and only ids it confirms
    // are skipped.
    //
    // Everything not confirmed — deleted, unknown, not visible, or the
    // call itself failed — is uploaded again.
    const skip = new Map();   // rel -> { assetId, sourceHash }
    if (resumeFrom) {
      const claimed = journal.uploadedAssetIds(resumeFrom);
      let live = new Set();
      try {
        live = await freeframe.checkExistingAssets(claimed);
      } catch (err) {
        // A failed check means we know nothing, so we skip nothing.
        send({ phase: "resume-check-failed", error: String(err.message || err) });
      }
      for (const f of resumeFrom.files || []) {
        if (f.ok === true && f.assetId && live.has(f.assetId)) {
          skip.set(f.file, { assetId: f.assetId, sourceHash: f.sourceHash ?? null });
        }
      }
    }

    const uploaded = [];
    const errors = [];
    // §97A — files this run did not upload because a previous one already
    // had. Reported rather than invisible: a job that uploaded 3 of 975
    // files should say why.
    const resumedSkips = [];
    // Which files THIS run has recorded as present — uploaded or confirmed
    // already there. Read once after the loop to decide whether the
    // predecessor journal is now redundant.
    const journaledOk = new Set();
    let doneBytes = 0;

    for (const r of uploadable) {
      // §212 — cancel now takes effect INSIDE a file, not only between them.
      //
      // The §98 comment that used to sit here said stopping mid-file "would
      // leave an incomplete S3 upload to reconcile". That is no longer true:
      // uploadFile takes an AbortSignal, aborts the in-flight PUTs and calls
      // /upload/abort on the way out. Waiting was the worse option anyway —
      // a 100 GB file meant hours between pressing Cancel and the job ending.
      //
      // This check stays because it is still the cheapest place to stop, and
      // BEFORE it comes the pause wait, same ordering as §95: a job cancelled
      // while paused wakes here and exits on the very next line, instead of
      // falling through and uploading one more whole file.
      await waitIfPaused();
      if (cancelled) break;
      // §97A — confirmed present on the server by the check above, so this
      // file is not uploaded a second time. Its bytes still count towards
      // progress: from the user's point of view the file IS in the
      // project, and a progress bar that ignored it would report a job
      // smaller than the one they started.
      const already = skip.get(r);
      if (already) {
        doneBytes += sizes.get(r) || 0;
        // AUDIT FIX — this journal must record the file too.
        //
        // A resumed job writes a NEW journal under a new id. Skipping a
        // file without recording it left the new journal claiming fewer
        // files than the job actually covered, so a cancel → resume →
        // cancel → resume chain re-uploaded the originals: the second
        // resume reads the newest journal, sees nothing about them, and
        // sends them again. The file IS on the server and its asset id is
        // known — that is exactly what an ok:true row means.
        journal.appendFileResult(self.id, {
          file: r,
          ok: true,
          bytes: sizes.get(r) || 0,
          assetId: already.assetId,
          sourceHash: already.sourceHash || undefined,
        }).catch(() => {});
        journaledOk.add(r);
        send({ phase: "file-done", file: r, ok: true, skipped: true, copiedBytes: doneBytes, totalBytes });
        resumedSkips.push({ file: r, assetId: already.assetId, sourceHash: already.sourceHash });
        continue;
      }
      send({ phase: "file-start", file: r, bytes: sizes.get(r) });
      // §213 — the MULTIPART SESSION a previous run left for this exact
      // file, if any. §97A could only skip whole files that had finished;
      // a 97 GiB file interrupted at 80% started again from zero. This is
      // what makes "only the missing parts" possible, and it is read from
      // the journal being resumed, never re-derived.
      const priorSession = resumeFrom ? journal.uploadSessionFor(resumeFrom, r) : null;
      try {
        const res = await freeframe.uploadFile({
          projectId,
          filePath: fullPath.get(r),
          assetName: path.basename(r),
          folderId: folderId || null,
          signal: cancelSignal.signal,
          resumeSession: priorSession,
          // Checked before each next PART is claimed, not between files.
          waitIfPaused,
          waitForAuth: waitForSignIn,
          // Journalled BEFORE the first part goes out — a session written
          // afterwards describes work a crash has already lost.
          onSession: (session) => journal.recordUploadSession(self.id, r, session),
          onProgress: ({ uploaded: u }) => {
            const overall = doneBytes + u;
            send({
              phase: "bytes", file: r, copiedBytes: overall, totalBytes,
              percent: totalBytes > 0 ? Math.min(100, (overall / totalBytes) * 100) : 100,
              // Cleared explicitly: JobQueue.updateProgress MERGES each tick
              // into the previous one, so a retry note would otherwise stay
              // on the row for the rest of the job — a part that recovered
              // on attempt 3 would read as still retrying an hour later.
              retryNote: null,
            });
          },
          // §212 — a retrying part is reported on the EXISTING progress
          // channel rather than through new UI. The panel already renders
          // `message` on a row, so "Part 1103 retrying (3/12)…" needs no new
          // component — and without it a seven-minute backoff is
          // indistinguishable from a hung app.
          // §213 — there is no denominator any more. "retrying 12/12" was
          // a promise to stop, and stopping is exactly what §213 removes.
          // What the row says instead distinguishes a hiccup (attempt 2,
          // back in a second) from a connection that is actually down
          // (backoff pinned at the 60s cap, waiting), and names the last
          // reason either way.
          onRetry: ({ part, attempt, reason, waitingFor, nextAttemptAt, delayMs }) => {
            const where = part == null ? "completing the upload" : `part ${part}`;
            const retryNote = waitingFor === "auth"
              ? `${where}: signed out — waiting for sign-in (${reason})`
              : waitingFor === "connection"
                ? `waiting for connection — ${where} retrying in ${Math.round((delayMs || 0) / 1000)}s`
                  + ` (attempt ${attempt}; ${reason})`
                : `${where} retrying (attempt ${attempt}; ${reason})`;
            send({
              phase: "retry", file: r, part, attempt, of: null,
              waitingFor: waitingFor || null,
              nextAttemptAt: nextAttemptAt || null,
              copiedBytes: doneBytes, totalBytes,
              // `retryNote` rather than a new UI concept: the row already
              // renders `statusNote` the same way for §95's refused-resume
              // reason, so this is one more string in the existing meta line.
              retryNote,
            });
          },
        });
        uploaded.push(res);
        doneBytes += sizes.get(r) || 0;
        // The file is complete, so its session is not something to resume.
        // Left behind, it would have a later resume list parts for an
        // upload the server has already finished.
        journal.clearUploadSession(self.id, r).catch(() => {});
        if (res && res.resumed) {
          send({
            phase: "file-resumed", file: r,
            partsAlreadyPresent: res.partsAlreadyPresent,
            totalParts: res.totalParts,
            resumedBytes: res.resumedBytes,
          });
        }
        // §97A — recorded per file, so a crash after this point leaves
        // proof this one is already on the server. Not awaited, matching
        // the copy path: an upload must not wait on a log write.
        journal.appendFileResult(self.id, {
          file: r,
          ok: true,
          bytes: sizes.get(r) || 0,
          assetId: res && res.assetId,
          versionId: res && res.versionId,
        }).catch(() => {});
        journaledOk.add(r);
        send({ phase: "file-done", file: r, ok: true, copiedBytes: doneBytes, totalBytes });
      } catch (err) {
        // §212 — a cancel is not a failure.
        //
        // Cancel now aborts the in-flight part PUTs, so the file currently
        // uploading throws "Upload cancelled". Recording that as an error
        // made every cancel report "1 file failed" and wrote an ok:false
        // journal row — which a later resume reads as "this file is broken"
        // rather than "this file was never finished". The summary already
        // carries `cancelled: true`; that is where a cancel belongs.
        //
        // `cancelled` is checked as well as the error, so an abort from
        // anywhere else (a real AbortError from the network stack) is still
        // reported as the failure it is.
        if (cancelled && freeframe.isCancellationError(err)) {
          send({ phase: "file-done", file: r, ok: false, cancelled: true });
          break;
        }
        errors.push({ file: r, error: String(err.message || err) });
        journal.appendFileResult(self.id, {
          file: r, ok: false, bytes: sizes.get(r) || 0,
          error: String(err.message || err),
        }).catch(() => {});
        send({ phase: "file-done", file: r, ok: false });
      }
    }

    // AUDIT FIX — retire the journal this run resumed FROM, once this
    // run's own journal has superseded it.
    //
    // A resumed job is a new job with a new id and its own journal; the
    // old one was never finished, discarded or released by anything. It
    // stayed on disk marked "running", kept being offered, and accepting
    // it later re-uploaded everything the resumed run had sent — the
    // duplicate this whole feature exists to prevent.
    //
    // The condition is superseded-ness, not completion. The predecessor's
    // entire value is "these files are already on the server"; once this
    // run has recorded every one of them itself, it says everything the
    // old one did and the old one is redundant. A run cancelled before
    // reaching them all keeps it, because those files would otherwise
    // have no record at all — and losing a record means re-uploading,
    // which is the direction to err in.
    if (resumeJobId && resumeFrom) {
      const claimed = (resumeFrom.files || [])
        .filter((f) => f.ok === true && f.assetId)
        .map((f) => f.file);
      if (claimed.every((f) => journaledOk.has(f))) {
        await journal.discardJournal(LOG_DIR(), resumeJobId).catch(() => {});
      }
    }

    // §97A — the resume's own verification pass.
    //
    // ONLY on a resumed job, and deliberately over the WHOLE set rather
    // than the files this run uploaded: the pre-crash portion is exactly
    // the part nothing ever re-checked. The journal's claim about it was
    // written by a process that then died, and resume is the one moment
    // where trusting that claim silently would hide a bad file forever.
    //
    // Local-only. It re-reads each source file and compares to the hash
    // the journal recorded; it does not ask the server, because what is
    // in question is whether the bytes we uploaded were the bytes we
    // thought, not whether they arrived.
    //
    // A MISMATCH DOES NOT FAIL THE JOB. Every byte is already on the
    // server, and failing here would report a successful upload as broken
    // while changing nothing about it. It is reported instead — in the
    // summary, and as an error row so it reaches the log and the panel —
    // because a file whose source no longer hashes to what was uploaded is
    // something a person has to look at, not something to resolve
    // automatically.
    let resumeVerification = null;
    if (resumeFrom) {
      const claims = (resumeFrom.files || []).filter((f) => f.ok === true && f.sourceHash);
      const checked = [];
      const mismatched = [];
      const unreadable = [];
      for (const f of claims) {
        const local = fullPath.get(f.file);
        if (!local) { unreadable.push({ file: f.file, reason: "not part of this job" }); continue; }
        try {
          const hash = await hashFileOnDisk(local);
          checked.push(f.file);
          if (hash !== f.sourceHash) {
            mismatched.push({ file: f.file, journalHash: f.sourceHash, currentHash: hash });
          }
        } catch (err) {
          unreadable.push({ file: f.file, reason: String(err.message || err) });
        }
      }
      resumeVerification = {
        ran: true, checked: checked.length,
        mismatched, unreadable,
        ok: mismatched.length === 0 && unreadable.length === 0,
      };
      for (const m of mismatched) {
        errors.push({
          file: m.file,
          error: "Resume check: this file's contents have changed since it was uploaded "
               + `(journal ${String(m.journalHash).slice(0, 12)}…, now ${String(m.currentHash).slice(0, 12)}…)`,
        });
      }
      for (const u of unreadable) {
        errors.push({ file: u.file, error: `Resume check: could not re-read — ${u.reason}` });
      }
    }

    const summary = {
      mode: "UPLOAD",
      algorithmLabel: "FreeFrame upload",
      sourcePath: sourcePath || (pickedFiles.length === 1 ? pickedFiles[0] : `${pickedFiles.length} selected files`),
      nodes: [],
      destPaths: [`FreeFrame project ${projectId}`],
      cancelled,
      // §212 — the UPLOADABLE set, not every file walked. Skipped sidecars
      // are reported separately below; counting them here would make the
      // verdict (`filesCopied === totalFiles`) permanently false on any card
      // that carries one, and would stop the progress bar short of 100%.
      totalFiles: uploadable.length,
      filesCopied: uploaded.length,
      fileCopiesVerified: uploaded.length,
      totalFileCopies: uploadable.length,
      totalBytes,
      copiedBytes: doneBytes,
      legCount: 1,
      mismatches: [],
      errors,
      // Deliberately NOT claiming verification: the app has not re-read
      // these bytes back from FreeFrame and compared them. Post-upload
      // checksum verification is the roadmap's phase-1 requirement and is
      // NOT implemented here -- saying "verified" would be a lie about the
      // one thing this tool exists to prove.
      allVerified: false,
      uploadOnly: true,
      // §97A — present only on a resumed job, and its own block: it says
      // something about the SOURCE files, not about what the server holds,
      // and folding it into allVerified would be the lie the comment above
      // exists to avoid.
      resumeVerification,
      resumedSkips: resumedSkips.length ? resumedSkips : undefined,
      // §212 — files deliberately not uploaded because FreeFrame has no type
      // for them. NOT errors, and NOT presented as uploaded: a skipped file
      // is not in the project, so the panel and the log both say so and the
      // "safe to wipe" question is never answered yes on their behalf.
      skipped: skipped.length ? skipped : undefined,
      durationMs: Date.now() - startedAt,
      files: [],
    };
    send({ phase: "done", summary });
    return summary;
  } finally {
    self._cancel = null;
  }
  }
});

// Copy job. The renderer sends plain path strings; every filesystem
// operation happens here, in the main process, exactly like volumes:list.
//
// Progress is pushed on its own `copy:progress` channel rather than being
// returned by this handler, because `invoke` can only resolve once — the
// caller awaits the final summary while the UI updates from the stream.
ipcMain.handle("copy:start", async (event, payload) => {

  const sourcePath = typeof payload?.sourcePath === "string" ? payload.sourcePath : null;
  // Item 5 — a source can be individually-chosen files rather than a
  // directory to walk. Sanitized the same way `nodes` is: this is the
  // untrusted side of the boundary and these become real read paths.
  const sourceFiles = Array.isArray(payload?.sourceFiles)
    ? payload.sourceFiles.filter((p) => typeof p === "string" && p)
    : null;

  // The destination tree. Sanitized field-by-field rather than passed
  // through: the renderer is the untrusted side of this boundary by design
  // (it renders user-supplied volume names), and copy-engine.js takes raw
  // filesystem paths. Structural validity — cycles, missing parents,
  // nesting — is re-checked inside the engine, so a malformed tree can't
  // get through by going around this handler either.
  const nodes = Array.isArray(payload?.nodes)
    ? payload.nodes
        .filter((n) => n && typeof n.path === "string" && typeof n.id === "string")
        .map((n) => ({
          id: n.id,
          path: n.path,
          parentId: typeof n.parentId === "string" ? n.parentId : null,
        }))
    : [];

  if (!sourcePath && !(sourceFiles && sourceFiles.length)) throw new Error("No source selected");
  if (nodes.length === 0) throw new Error("No destination selected");

  // Item 3 — a project as the source. The engine takes a source *provider*
  // rather than only a path, so this is a different kind of source, not a
  // download staged into a temp directory and copied from there.
  const projectSource = sourcePath && sourcePath.startsWith("freeframe://")
    ? freeframeSource(
        sourcePath.slice("freeframe://".length),
        typeof payload?.sourceFolderId === "string" ? payload.sourceFolderId : null
      )
    : null;
  if (projectSource && nodes.some((n) => n.path.startsWith("freeframe://"))) {
    throw new Error("A project can't be both the source and a destination of one job");
  }

  // §105B — resuming means starting the SAME job again with the previous
  // attempt's journal in hand, exactly as the upload path does. Nothing
  // about the job's inputs changes; what changes is that files still
  // present at their recorded size are not copied a second time.
  //
  // Read here, before the job is queued, so a missing or corrupt journal
  // simply means "no resume" and the job runs as a normal, complete copy
  // rather than failing.
  const resumeJobId = typeof payload?.resumeJobId === "string" && payload.resumeJobId
    ? payload.resumeJobId : null;
  const resumeFrom = resumeJobId ? await journal.readJournal(LOG_DIR(), resumeJobId) : null;

  // Validated rather than passed through: an unknown name would otherwise
  // surface as a mid-copy throw after files had already been written.
  const algorithm = isSupported(payload?.algorithm) ? payload.algorithm : DEFAULT_ALGORITHM;

  // §86 — read at job start and captured for this job, the same way the
  // live algorithm is. Changing the setting mid-copy must not retune a
  // job already running.
  const jobSettings = await settings.readSettings();
  // §103 — three settings, not two: off / after / during. Captured here
  // with the algorithm, so changing the setting mid-copy cannot retune a
  // job already running.
  const finalizedTiming = jobSettings.finalizedTiming || "off";
  const finalizedAlgorithm = finalizedTiming !== "off"
    ? (isSupported(settings.finalizedAlgoFor(jobSettings))
        ? settings.finalizedAlgoFor(jobSettings)
        : DEFAULT_ALGORITHM)
    : null;

  // ── Naming template (§10 / §18b) ──
  //
  // Validated HERE, before a single byte moves. The renderer blocks the
  // Start button on the same rules, but that's a courtesy: the failure
  // this prevents is writing a folder literally named "{operator}" onto
  // someone's drive, which only looks wrong hours later — by which point
  // the card may already be back in the camera.
  const naming = payload?.naming && typeof payload.naming === "object" ? payload.naming : null;
  let mapRel = null;
  let filters = null;
  let renamesFiles = false;
  // An explicit, per-job acknowledgement (§23d) — never persisted, so the
  // next job asks again rather than a one-off decision quietly becoming a
  // permanent setting.
  const allowFragileRename = payload?.allowFragileRename === true;
  if (naming) {
    const values = naming.values && typeof naming.values === "object" ? naming.values : {};
    const fields = Array.isArray(naming.fields) ? naming.fields : [];

    // §22g — fields switched off for THIS transfer. Their tokens are
    // stripped from the templates rather than substituted with empty
    // strings, which would leave the separator behind and produce a folder
    // called "20260816_". Re-derived here rather than trusted as a
    // pre-stripped template, so the renderer cannot smuggle in a pattern
    // the validation below never saw.
    const disabled = Array.isArray(naming.disabledFields)
      ? naming.disabledFields.filter((k) => typeof k === "string" && k)
      : [];
    const folderTemplate = omitTokens(naming.folderTemplate, disabled);
    const fileTemplate = omitTokens(naming.fileTemplate, disabled);

    const off = new Set(disabled);
    const missing = fields
      .filter((f) => f && f.required && !off.has(f.key) && !String(values[f.key] ?? "").trim())
      .map((f) => f.label || f.key);
    if (missing.length) {
      throw new Error(
        `Fill in ${missing.join(", ")} before starting — ${missing.length === 1 ? "it is" : "they are"} used in the folder name.`,
      );
    }

    // §65c — a folder pattern that would create one folder per file is
    // refused here as well as in the editor. This is the defensive half:
    // a preset hand-edited on disk, or imported, never passed through the
    // editor's own check.
    const folderErr = folderPatternError(folderTemplate);
    if (folderErr) throw new Error(folderErr);

    // A token nothing can fill would otherwise render literally.
    for (const [label, tpl] of [["Folder name", folderTemplate], ["File name", fileTemplate]]) {
      const unknown = unknownTokens(tpl || "", Object.keys(values));
      if (unknown.length) {
        throw new Error(
          `${label} pattern uses ${unknown.map((t) => `{${t}}`).join(", ")}, which ${unknown.length === 1 ? "is not a" : "are not"} known field${unknown.length === 1 ? "" : "s"}.`,
        );
      }
    }

    // Re-normalized here rather than trusted: the renderer is the untrusted
    // side of this boundary, and these decide which files get copied.
    filters = normalizeFilters(naming.filters);
    // §71 — the same predicate the renderer asks before consuming a
    // {sourcecounter} value, so a job can never rename without advancing
    // the counter or advance it without renaming.
    renamesFiles = rendersNewFileNames(naming.fileTemplate, disabled);

    const jobSuffix = presets.normalizeAutoSuffix(naming.autoSuffix);
    mapRel = buildRelMapper({
      folderTemplate,
      fileTemplate,
      values,
      sourceLabel: sourcePath || (sourceFiles && sourceFiles[0]) || "",
      flatten: wantsFlatten(filters),
      // Clamped rather than trusted: the renderer holds the number claimed
      // when this source was assigned, and it ends up in a folder name.
      sourceCounter: presets.normalizeCounter(naming.sourceCounter),
      // §77 — re-normalized here for the same reason every other field on
      // this payload is: the renderer sent it, and it decides what every
      // file in this job is called.
      autoSuffixSource: jobSuffix.source,
      autoSuffixPosition: jobSuffix.position,
      // §78 — a manually-set date, or the live clock.
      now: resolveNow(naming.dateOverride),
    });
    // §65 — nothing is remembered from a job's values any more. The
    // Suggesting field type that consumed this history is gone.
  }

  // ── Queue it (§18c) ──
  //
  // Still resolves with the final summary, exactly as before queueing
  // existed: a caller awaits its own job and never has to know there is
  // a scheduler underneath. That contract is load-bearing -- the whole
  // existing e2e suite awaits startCopy().
  const volumes = await volumesForKeys();
  const destPathsForKeys = nodes.map((n) => n.path);

  const { job, settled } = jobs.add({
    id: crypto.randomUUID(),
    kind: projectSource ? "download" : "copy",
    mode: payload?.concurrencyMode,
    label: path.basename(sourcePath || (sourceFiles && sourceFiles[0]) || "Copy") || "Copy",
    sourceLabel: sourcePath || (sourceFiles ? `${sourceFiles.length} files` : ""),
    sourcePath: sourcePath || null,
    destLabels: destPathsForKeys.map((p) => path.basename(p) || p),
    destPaths: destPathsForKeys,
    sourceKey: volumeKeyOf(sourcePath || (sourceFiles && sourceFiles[0]), volumes),
    destKeys: Array.from(new Set(destPathsForKeys.map((p) => volumeKeyOf(p, volumes)).filter(Boolean))),
    // §72 — only when this job actually renamed, which is the same
    // condition §71 uses to claim the number in the first place. Without
    // that gate a plain copy would be filed under whatever stale counter
    // value happened to be in the payload.
    cardNumber: renamesFiles && naming ? presets.normalizeCounter(naming.sourceCounter) : null,
    payload: { run: async (self) => {
      let cancelled = false;
      // §95 — in-session pause. The job stays alive in this process; its
      // copy loop parks between files rather than unwinding, so there is
      // nothing to journal, nothing to reconcile and no partial file.
      let paused = false;
      let resumeWaiters = [];
      const wake = () => { const w = resumeWaiters; resumeWaiters = []; for (const r of w) r(); };
      self._pause = () => { paused = true; };
      self._resume = () => { paused = false; wake(); };
      self._cancel = () => {
        cancelled = true;
        // Cancel ALWAYS wins over pause. A paused job's loop is parked in
        // waitIfPaused; without waking it, the cancel flag would be set and
        // never read, and the job would sit paused forever.
        paused = false;
        wake();
      };
      // §87 — opened here rather than at queue time: a job sitting in the
      // queue has copied nothing, and a journal for it would claim an
      // interrupted transfer that never started. Awaited so the file
      // exists before the first file-done can try to append to it.
      //
      // The naming state comes from the raw payload, not from the derived
      // mapRel: what a resume needs is the INPUT that produced the names
      // already on disk, so it can produce the same ones for the rest.
      await journal.startJournal(LOG_DIR(), self, {
        algorithm,
        finalizedAlgorithm,
        finalizedTiming,
        naming,
        sourceFiles,
        // §105B — the cascade topology, which destPaths cannot express.
        nodes,
      }).catch(() => {});

      // §105B — built AFTER the new journal is open and BEFORE any bytes
      // move. Statting here rather than at handler entry keeps the check
      // as close as possible to the copy it gates: a destination deleted
      // while the job sat queued must not be skipped on the strength of a
      // stat taken before it was queued.
      const resumeSkip = resumeFrom ? await journal.confirmedDestinations(resumeFrom) : null;
      // Which files THIS run has recorded as done — copied or skipped.
      // Read once at the end to decide whether the predecessor journal has
      // been fully superseded.
      const journaledOk = new Set();
      // §105E — the first file this run genuinely copied, for the log.
      let resumedFirstCopied = null;
      const summary = await runCopyJob({
        sourcePath,
        sourceFiles,
        source: projectSource,
        nodes,
        algorithm,
        mapRel,
        filters,
        renamesFiles,
        allowFragileRename,
        finalizedAlgorithm,
        finalizedTiming,
        resumeSkip,
        isCancelled: () => cancelled,
        waitIfPaused: () => (paused ? new Promise((res) => { resumeWaiters.push(res); }) : Promise.resolve()),
        onProgress: (p) => {
          // §87 — one append per finished file, so the file on disk is
          // never more than one file behind reality. Deliberately not
          // awaited: the copy must not wait on a log write, and a journal
          // that cannot be written is a lost resume, not a failed job.
          if (p.phase === "file-done") {
            journal.appendFileResult(self.id, p).catch(() => {});
            // §105B — what this run has on record, skipped files included.
            // A skipped file IS recorded (runLeg emits a normal file-done
            // for it), which is what lets a resume-of-a-resume know about
            // the originals instead of copying them a third time.
            if (p.ok === true && typeof p.file === "string") journaledOk.add(p.file);
            // §105E — where the resumed run actually picked up. The first
            // file it COPIED, not the first it saw: a resume's early
            // file-done events are the skipped ones, and reporting one of
            // those as the resume point would name a file this run never
            // read.
            if (resumeFrom && !resumedFirstCopied && p.resumed !== true
                && typeof p.file === "string") {
              resumedFirstCopied = p.file;
            }
          }
          // Enriched with speed/ETA (§58) before it goes anywhere, so both
          // listeners see one set of numbers rather than two.
          const enriched = jobs.updateProgress(self.id, p) || p;
          // The legacy single-job channel stays for now: the footer and
          // several existing tests still listen on it. The panel uses
          // jobs:changed instead.
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("copy:progress", enriched);
          }
        },
      });
      if (projectSource && projectSource.skipped.length) {
        summary.skippedAssets = projectSource.skipped;
      }

      // §105B — retire the journal this run resumed FROM, once this run's
      // own journal has superseded it. Same rule and same reasoning as the
      // upload path: the condition is superseded-ness, not completion.
      //
      // The predecessor's entire value is "these files are already at the
      // destination". Once this run has recorded every one of them itself,
      // it says everything the old one did and the old one is redundant. A
      // run cancelled before reaching them all keeps it, because those
      // files would otherwise have no record at all — and losing a record
      // means copying again, which is the direction to err in.
      if (resumeJobId && resumeFrom) {
        const claimed = (resumeFrom.files || [])
          .filter((f) => f && f.ok === true)
          .map((f) => f.file);
        if (claimed.every((f) => journaledOk.has(f))) {
          await journal.discardJournal(LOG_DIR(), resumeJobId).catch(() => {});
        }
      }

      // §105B — recorded on the summary so the log and the panel can say a
      // job was a continuation rather than a fresh copy, and how much of it
      // was taken on the journal's word.
      if (resumeFrom) {
        summary.resumedFrom = {
          jobId: resumeJobId,
          startedAt: resumeFrom.startedAt || null,
          // Destination FILES skipped, which is what was not re-read. With
          // several destinations one source file can account for several.
          skippedDestinations: resumeSkip ? resumeSkip.size : 0,
          claimedFiles: (resumeFrom.files || []).filter((f) => f && f.ok === true).length,
          // §105E — the two ends of the gap. The last thing the original
          // run got through before it died, and the first thing this one
          // had to do itself.
          stoppedAfter: (() => {
            const ok = (resumeFrom.files || []).filter((f) => f && f.ok === true);
            return ok.length ? ok[ok.length - 1].file : null;
          })(),
          resumedAt: resumedFirstCopied,
          // Said plainly rather than left to inference: this is what the
          // resume actually checked before trusting the journal.
          check: "stat + size against the journal's recorded destination size",
        };
      }
      return summary;
    } },
  });

  const result = await settled;

  // The rename-fragility refusal (§23d) is RETURNED, not thrown. A thrown
  // Error crosses the IPC boundary as a message string with its `code`
  // stripped, and the renderer has to tell this apart from a disk failure:
  // this one is a question the user can answer ("proceed anyway?"), and
  // every other failure is not.
  if (result && result.failed && result.errorCode === "RENAME_FRAGILE") {
    return { blocked: "RENAME_FRAGILE", message: result.error, fragile: result.errorDetail || [] };
  }

  // A queued-then-cancelled job never ran; a failed one carries its
  // error. Both need to reach the awaiting caller as they did before.
  if (result && result.failed) throw new Error(result.error);
  return result;
});

ipcMain.handle("copy:cancel", async (_e, { id } = {}) => {
  // No id cancels everything, preserving what the old single-job Cancel
  // button meant when there was only ever one job to cancel.
  if (id) return { cancelling: jobs.cancel(id) };
  const n = jobs.running.length + jobs.queued.length;
  jobs.cancelAll();
  return { cancelling: n > 0 };
});

// §95 — in-session pause/resume. Deliberately id-only, unlike cancel's
// no-id "everything" form: pausing every job at once is not a thing anyone
// asked for, and Cancel's blanket form exists only for backwards
// compatibility with the single-job button that predated the queue.
ipcMain.handle("copy:pause", async (_e, { id } = {}) => ({ ok: jobs.pause(id) }));
ipcMain.handle("copy:resume", async (_e, { id } = {}) => {
  const ok = jobs.resume(id);
  // The refusal reason travels with the answer, so a caller that wants to
  // say something does not have to re-derive why.
  const job = jobs.jobs.find((j) => j.id === id);
  return { ok, note: (job && job.statusNote) || null };
});

ipcMain.handle("jobs:list", async () => jobs.snapshot());
// §59 — history housekeeping. Both refuse anything still queued or
// running; the queue enforces that, not this handler, so the rule lives in
// one place and the detached window cannot route around it.
ipcMain.handle("jobs:remove", async (_e, { id } = {}) => jobs.removeFinished(id));
ipcMain.handle("jobs:clear", async () => jobs.clearFinished());

// Takes a job id, never a path. The renderer asking main to open an
// arbitrary filesystem path it supplied would be a real hole; looking the
// path up from our own job record means only files this app wrote are
// reachable through it.
ipcMain.handle("jobs:open-log", async (_e, { id } = {}) => {
  const job = jobs.jobs.find((j) => j.id === id);
  if (!job || !job.logPath) return { ok: false, error: "No log for that job." };
  const err = await shell.openPath(job.logPath);
  return err ? { ok: false, error: err } : { ok: true, path: job.logPath };
});

// ── Detachable panel (§18c) ──
// The panel is a tab in the main window by default. Detaching moves it to
// its own BrowserWindow; both render from the same `jobs:changed`
// broadcast, so nothing has to be handed over or kept in sync.
function notifyDock() {
  const detached = Boolean(panelWindow && !panelWindow.isDestroyed());
  for (const w of [mainWindow, panelWindow]) {
    if (w && !w.isDestroyed()) w.webContents.send("panel:docked-changed", detached);
  }
}

ipcMain.handle("panel:detach", async () => {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.focus();
    return { detached: true };
  }
  panelWindow = new BrowserWindow({
    width: 720, height: 420, title: "Transfers",
    parent: mainWindow || undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  panelWindow.loadFile(path.join(__dirname, "..", "renderer", "panel.html"));
  // Closing the detached window re-docks rather than losing the panel --
  // the spec's requirement, and the state was never in the window anyway.
  panelWindow.on("closed", () => {
    panelWindow = null;
    notifyDock();
  });
  panelWindow.webContents.on("did-finish-load", () => {
    broadcastJobs();
    notifyDock();
  });
  notifyDock();
  return { detached: true };
});

ipcMain.handle("panel:dock", async () => {
  if (panelWindow && !panelWindow.isDestroyed()) panelWindow.close();
  return { detached: false };
});

// Lets a user pick any folder as a source or destination, not just a
// mounted volume root — offloading into a dated subfolder on a big drive is
// the normal case, not the exception. The native dialog is also the
// mechanism that triggers macOS's own file-access permission prompt for a
// location the app hasn't been granted yet.
// ── Item 6: recent folder per device ──
// A small JSON file in userData rather than in-memory: the point is that
// re-selecting yesterday's destination doesn't mean browsing to it again,
// and that only pays off across restarts. Keyed by mountPoint, which is
// stable for the life of a mount; a drive that comes back under a
// different /Volumes name simply has no memory yet, which is correct
// rather than wrong.
//
// Recents are kept **per device AND per role**: { mountPoint: { source: [],
// destination: [] } }. One shared value per device was actively wrong, not
// just limited — the last folder picked for either role overwrote the
// other's memory, so a drive whose source was "PROG" and destination was
// "Prints" offered "Prints" under both labels.
function recentsFile() {
  return path.join(app.getPath("userData"), "recent-folders.json");
}

const RECENT_ROLES = ["source", "destination"];
const RECENTS_PER_ROLE = 5;

/**
 * Coerce whatever is on disk into the current shape.
 *
 * The legacy `{ mountPoint: "/some/folder" }` form is **dropped**, not
 * migrated. That value was "the last folder used for either role" — which
 * role is unrecoverable, and copying it into both slots would reproduce on
 * first launch exactly the duplicated "Source: Prints / Destination:
 * Prints" listing this change exists to fix. One-time loss of a
 * convenience, in exchange for never showing a folder under a role it was
 * never used for.
 */
/**
 * A recent entry is either a filesystem path (a drive) or a FreeFrame
 * folder selection (§24a).
 *
 * The project case cannot be a bare string: what has to be remembered is
 * `{id, name, path}`, and the id is the only part the API accepts. Storing
 * just the path would mean re-resolving it against a folder tree that may
 * have been renamed since.
 */
function isRecentEntry(v) {
  if (typeof v === "string") return Boolean(v);
  return Boolean(v && typeof v === "object" && typeof v.id === "string" && v.id);
}

/** Identity for de-duplication: a path, or a folder id. */
function recentKey(v) {
  return typeof v === "string" ? v : v.id;
}

function normalizeRecents(raw) {
  const out = {};
  for (const [device, value] of Object.entries(raw || {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = {};
    for (const role of RECENT_ROLES) {
      const v = value[role];
      // A single string is the intermediate two-slot shape; both it and a
      // list normalize to a list.
      const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
      const clean = list.filter(isRecentEntry).slice(0, RECENTS_PER_ROLE);
      if (clean.length) entry[role] = clean;
    }
    if (entry.source || entry.destination) out[device] = entry;
  }
  return out;
}

async function readRecents() {
  try {
    return normalizeRecents(JSON.parse(await fsp.readFile(recentsFile(), "utf8")));
  } catch {
    return {};
  }
}

async function writeRecents(recents) {
  try {
    await fsp.mkdir(path.dirname(recentsFile()), { recursive: true });
    await fsp.writeFile(recentsFile(), JSON.stringify(recents, null, 2));
  } catch {
    // Losing the convenience of a remembered folder must never break the
    // actual assignment the user just made.
  }
  return recents;
}

ipcMain.handle("recent-folders:get", async () => readRecents());

ipcMain.handle("recent-folders:remember", async (_event, { device, role, folder } = {}) => {
  const recents = await readRecents();
  // The role is required. Guessing one would put a folder under a heading
  // it was never used for, which is the bug being fixed.
  if (!RECENT_ROLES.includes(role)) return recents;
  if (typeof device !== "string" || !device || !isRecentEntry(folder)) return recents;

  const entry = recents[device] || (recents[device] = {});
  // Re-picking a folder promotes it rather than duplicating it. Compared by
  // id for a project selection, since its display name can change without
  // it being a different folder.
  const key = recentKey(folder);
  entry[role] = [folder, ...(entry[role] || []).filter((f) => recentKey(f) !== key)]
    .slice(0, RECENTS_PER_ROLE);
  return writeRecents(recents);
});

// Clears one role's list on one device — the scope of the submenu the
// "Clear Recents" item sits in. Deliberately not global: nothing in that
// submenu suggests it would wipe the other role, or other drives.
ipcMain.handle("recent-folders:clear", async (_event, { device, role } = {}) => {
  const recents = await readRecents();
  if (!RECENT_ROLES.includes(role) || typeof device !== "string") return recents;
  if (recents[device]) {
    delete recents[device][role];
    if (!recents[device].source && !recents[device].destination) delete recents[device];
  }
  return writeRecents(recents);
});

// ── Item 8: cosmetic display-name override ──
// Renames how a card is LABELLED in this app only. It never touches the
// real volume or folder name on disk — that would be a destructive
// filesystem operation dressed up as a UI convenience. The full
// operator/talent/camera metadata-preset system that drives folder naming
// at copy time is a separate, much larger roadmap item (§10) and is
// deliberately not this.
//
// Persisted the same way recent folders are, keyed by mountPoint.
function namesFile() {
  return path.join(app.getPath("userData"), "display-names.json");
}

async function readNames() {
  try {
    return JSON.parse(await fsp.readFile(namesFile(), "utf8"));
  } catch {
    return {};
  }
}

ipcMain.handle("display-names:get", async () => readNames());

ipcMain.handle("display-names:set", async (_event, { mountPoint, name } = {}) => {
  if (typeof mountPoint !== "string" || !mountPoint) return {};
  const names = await readNames();
  const trimmed = typeof name === "string" ? name.trim().slice(0, 120) : "";
  // Empty clears the override and falls back to the real name, so there's
  // always a way back without hunting for a settings file.
  if (trimmed) names[mountPoint] = trimmed;
  else delete names[mountPoint];
  try {
    await fsp.mkdir(path.dirname(namesFile()), { recursive: true });
    await fsp.writeFile(namesFile(), JSON.stringify(names, null, 2));
  } catch {
    /* a cosmetic label failing to persist must not break the assignment */
  }
  return names;
});

// `allowFiles` adds individual files to what the panel will accept. It's
// off by default because a *destination* must be a directory — but a
// source can legitimately be one clip, which the directory-only panel
// rendered dimmed and unselectable, with no explanation.
ipcMain.handle("dialog:choose-folder", async (_event, { title, defaultPath, allowFiles } = {}) => {
  const options = {
    title: title || "Choose folder",
    properties: allowFiles
      ? ["openDirectory", "openFile", "multiSelections", "createDirectory"]
      : ["openDirectory", "createDirectory"],
  };
  // Roots the dialog inside a specific device. Without this, picking
  // "DAY_01" while offloading three cards at once gives no way to tell
  // which drive that folder is actually on.
  if (typeof defaultPath === "string" && defaultPath) {
    // Only if it still exists — a stale path makes the native dialog open
    // somewhere arbitrary rather than erroring, which is worse than just
    // falling back to the default location.
    try {
      const st = await fsp.stat(defaultPath);
      if (st.isDirectory()) options.defaultPath = defaultPath;
    } catch { /* fall through to the system default */ }
  }
  const result = await dialog.showOpenDialog(mainWindow, options);
  if (result.canceled || result.filePaths.length === 0) return null;
  // Single path for the folder-only case, so every existing caller is
  // unchanged. When files were allowed, the caller gets the full
  // selection plus what it actually is, since it has to branch on that.
  if (!allowFiles) return result.filePaths[0];
  const stats = await Promise.all(result.filePaths.map((p) => fsp.stat(p).catch(() => null)));
  const dirs = result.filePaths.filter((_, i) => stats[i] && stats[i].isDirectory());
  const files = result.filePaths.filter((_, i) => stats[i] && stats[i].isFile());
  // A directory wins if one was picked: mixing "walk this tree" with
  // "these exact files" in one source has no single sensible meaning.
  if (dirs.length) return { kind: "dir", paths: [dirs[0]] };
  if (files.length) return { kind: "files", paths: files };
  return null;
});

/** Split a mixed list of dropped/selected paths into one source shape. */
async function classifyPaths(paths) {
  const stats = await Promise.all(paths.map((p) => fsp.stat(p).catch(() => null)));
  const dirs = paths.filter((_, i) => stats[i] && stats[i].isDirectory());
  const files = paths.filter((_, i) => stats[i] && stats[i].isFile());
  if (dirs.length) return { kind: "dir", paths: [dirs[0]], ignored: paths.length - 1 };
  if (files.length) return { kind: "files", paths: files, ignored: paths.length - files.length };
  return null;
}

// Used by the OS drag-and-drop path, which gets a bag of paths from the
// drop event and needs the same classification the picker does.
ipcMain.handle("dialog:classify-paths", async (_event, { paths } = {}) =>
  Array.isArray(paths) && paths.length ? classifyPaths(paths.filter((p) => typeof p === "string")) : null
);

app.whenReady().then(async () => {
  // A second launch hands over to the running copy and quits; it must not
  // flash a window of its own on the way out.
  if (!PRIMARY_INSTANCE) return;
  // Permissions for the embedded web app are scoped to the server the
  // desktop is signed in to, read live so a change of server applies.
  hardening.installPermissionHandlers(() => {
    try { return new URL(freeframe.status().baseUrl).origin; } catch { return null; }
  });
  buildAppMenu();
  createWindow();
  startVolumeWatcher();
  // Restores a previous session from the OS keychain, if there is one.
  await freeframe.loadSession().catch(() => {});
  peers = createPeersService({
    freeframe,
    settings,
    broadcast,
    getMainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  });
  peers.sync();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/**
 * §105C — quitting while a transfer is running.
 *
 * NATIVE dialog, deviating from this app's own convention that every
 * confirmation is a renderer modal (`ff-backdrop`). Those are all
 * mid-session decisions with a healthy window to render them; this one
 * fires while the app is tearing down, and `before-quit` has to decide
 * synchronously — a renderer round-trip needs a window that may already
 * be going away, and a confirmation that fails to appear would let the
 * quit through silently, which is the exact outcome it exists to prevent.
 *
 * DEVIATION FROM THE SPEC, stated rather than buried: §105C says to
 * block on running and NOT on paused. This uses JobQueue's own `active`
 * getter, which is running OR paused, for three reasons. A paused job's
 * transfer is interrupted by a quit exactly as much as a running one's —
 * the bytes are equally not copied. The queue already defines `active`
 * with precisely this meaning ("neither is history, and neither may be
 * trimmed, cleared, or have its drives pulled out from under it"), and a
 * quit is that. And the failure mode of the narrower reading is silent:
 * someone pauses a transfer, quits, and is never told. `queued` still
 * does not block — it has copied nothing.
 */
let quitConfirmed = false;

const activeJobsForQuit = () => jobs.active;

app.on("before-quit", (event) => {
  // Set by "Quit anyway" below. Without it, the app.quit() that carries
  // out the user's own decision re-enters this handler and asks again,
  // forever.
  if (!quitConfirmed) {
    const active = activeJobsForQuit();
    if (active.length) {
      event.preventDefault();
      const names = active.map((j) => j.label || j.id).join(", ");
      const choice = dialog.showMessageBoxSync(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
        type: "warning",
        buttons: ["Cancel", "Quit anyway"],
        defaultId: 0,
        cancelId: 0,
        message: active.length === 1
          ? "A transfer is still running."
          : `${active.length} transfers are still running.`,
        // §105B is what makes the second sentence true for BOTH kinds.
        // Deliberately not promising an instant, unchecked continuation:
        // a resume re-checks every file it means to skip against what is
        // actually on disk first, and saying otherwise would oversell it.
        detail: `${names}\n\nQuitting now interrupts it. You can resume it next time you `
          + "open the app — FreeFrame re-checks what is actually on the destination against "
          + "what the job recorded before trusting any of it, and copies anything that is "
          + "missing or has changed.",
      });
      if (choice !== 1) return;    // Cancel: the job keeps running, untouched.
      quitConfirmed = true;
      // Re-issued rather than falling through: this handler already
      // called preventDefault() for this attempt, and that cannot be
      // taken back.
      setImmediate(() => app.quit());
      return;
    }
  }
  clearTimeout(volumeDebounce);
  volumeWatcher?.close();
  volumeWatcher = null;
  // Drop out of colleagues' lists now rather than after the 60 s presence
  // TTL. Best effort: the quit doesn't wait on the network.
  if (peers) peers.shutdown().catch(() => {});
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
