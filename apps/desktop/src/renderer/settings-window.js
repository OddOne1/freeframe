// Settings window (§61).
//
// Was an in-page modal in index.html. It is a real BrowserWindow now, so
// this file holds no shared state with the main window: it reads from main
// and writes back through the same IPC the modal used, and main broadcasts
// the result to every window. Nothing here reaches into the main window.
//
// The naming-preset editor lives in preset-editor.js, loaded alongside this
// file — extracted rather than copied, since two copies of one editor is the
// drift this project keeps paying for.
"use strict";

const $ = (id) => document.getElementById(id);

function el(tag, opts = {}, children = []) {
  const n = document.createElement(tag);
  if (opts.class) n.className = opts.class;
  if (opts.text != null) n.textContent = opts.text;
  if (opts.title) n.title = opts.title;
  if (opts.onClick) n.addEventListener("click", opts.onClick);
  for (const c of children) if (c) n.appendChild(c);
  return n;
}
function icon(name) {
  const span = el("span", { class: "icon" });
  span.innerHTML = (window.FF_ICONS && window.FF_ICONS[name]) || "";
  return span;
}

// ── Tabs ─────────────────────────────────────────────────────────────────

for (const btn of document.querySelectorAll("nav button")) {
  btn.addEventListener("click", () => {
    for (const b of document.querySelectorAll("nav button")) {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    }
    for (const p of document.querySelectorAll(".tab-panel")) {
      p.classList.toggle("active", p.id === `tab-${btn.dataset.tab}`);
    }
  });
}

function showTab(name) {
  const btn = document.querySelector(`nav button[data-tab="${name}"]`);
  if (btn) btn.click();
}
window.freeframe.onSettingsTab(showTab);

// ── General: checksum algorithm ──────────────────────────────────────────
//
// This is now the ONLY place the algorithm is chosen. The toolbar picker it
// replaces was per-job; that override is gone, and a job reads this value
// at start time.

let algorithms = [];
let algorithm = null;            // live
let finalizedAlgorithm = null;   // finalized, when enabled
// §103 — "off" | "after" | "during". Replaces a boolean: the question was
// never whether to verify, but when.
let finalizedTiming = "off";
let builtInAlgo = null;
/**
 * §216 — have the stored values actually been read yet?
 *
 * renderAlgoList() is what takes the controls out of their disabled state,
 * and it runs from TWO places: loadSettings(), and the settings-changed
 * broadcast at the bottom of this file. The broadcast can arrive from
 * another window before phase 1 has finished — at which point `algorithms`
 * is still empty, and enabling on that path would produce exactly the
 * state all of this exists to prevent: an empty dropdown a person can
 * click.
 */
let settingsLoaded = false;

/**
 * §86 — one <select> per tier, plus the explanations once underneath.
 *
 * The old picker put a paragraph beside every option, because "xxh3 vs c4"
 * is not a choice anyone makes from a name alone. With two tiers that would
 * have printed the same four paragraphs twice, so the explanations moved
 * out to a read-only block and these became plain dropdowns.
 */
function fillAlgoSelect(sel, selected) {
  sel.replaceChildren();
  for (const a of algorithms) {
    const opt = el("option", { text: a.recommended ? `${a.label} (default)` : a.label });
    // el() sets value via the property, and an <option> needs it set before
    // it is selected against.
    opt.value = a.id;
    sel.appendChild(opt);
  }
  sel.value = selected || "";
}

function renderAlgoList() {
  const live = $("settings-live-checksum");
  const fin = $("settings-finalized-checksum");
  const timing = $("settings-finalized-timing");
  if (!live || !fin || !timing) return;

  fillAlgoSelect(live, algorithm);
  // Empty stored value means "follow live" (settings.js's finalizedAlgoFor),
  // so the dropdown shows what would actually run rather than nothing.
  fillAlgoSelect(fin, finalizedAlgorithm || algorithm);
  timing.value = finalizedTiming;
  // §216 — gated on the stored values having been READ, not merely on
  // this function running. Before that the controls stay `disabled` as the
  // markup leaves them: a dropdown with no options, or a checkbox showing
  // the markup's default rather than the file's, is worse than one that is
  // briefly inert — because it can be clicked.
  live.disabled = !settingsLoaded;
  timing.disabled = !settingsLoaded;
  // Visible but inert while off: hiding it would make the setting look
  // like it does nothing, and the algorithm is what it is about.
  fin.disabled = !settingsLoaded || finalizedTiming === "off";

  // §216 — and it says WHY it is inert. Only for the by-design reason;
  // the not-yet-loaded state disables everything (including `timing`) and
  // lasts milliseconds, so the two can never be confused on screen — and
  // `settingsLoaded` is what keeps the hint off the screen during it,
  // rather than claiming the timing is Off before anything has read it.
  const hint = $("settings-secondary-hint");
  if (hint) {
    const because = settingsLoaded && finalizedTiming === "off";
    hint.hidden = !because;
    hint.textContent = because
      ? "Choose when the second pass runs above to pick its algorithm."
      : "";
  }

  const note = $("settings-finalized-note");
  if (note) {
    note.textContent = finalizedTiming === "during"
      ? "Slower. Each file is re-read and re-hashed immediately after it copies, "
        + "before the next one starts, so the second read never overlaps with the "
        + "rest of the job. How much slower depends on the drive — largest on slow "
        + "media and large files, small when the file is still in cache."
      : finalizedTiming === "after"
        ? "Runs once, after every file has copied."
        : "";
  }

  const ref = $("algo-reference");
  if (ref) {
    ref.replaceChildren();
    for (const a of algorithms) {
      ref.appendChild(el("div", { class: "algo-ref-row" }, [
        el("div", { class: "algo-ref-name", text: a.recommended ? `${a.label} — default` : a.label }),
        el("div", { class: "algo-ref-blurb", text: a.blurb }),
      ]));
    }
    ref.appendChild(el("div", {
      class: "algo-guidance",
      text: "xxHash for speed (default) · MD5/SHA-1 to match an existing pipeline · "
          + "C4 when the checksum itself might need to prove something in a dispute.",
    }));
  }
}

/** Saved immediately rather than on a Done button: this window has no
 *  Cancel, so a deferred save would only invite closing it and losing the
 *  change. */
function wireChecksumControls() {
  const live = $("settings-live-checksum");
  const fin = $("settings-finalized-checksum");
  const timing = $("settings-finalized-timing");
  if (!live || !fin || !timing) return;

  live.addEventListener("change", async () => {
    algorithm = live.value;
    renderAlgoList();
    await window.freeframe.setSettings({ liveChecksumAlgo: algorithm });
  });
  fin.addEventListener("change", async () => {
    finalizedAlgorithm = fin.value;
    await window.freeframe.setSettings({ finalizedChecksumAlgo: finalizedAlgorithm });
  });
  timing.addEventListener("change", async () => {
    finalizedTiming = timing.value;
    renderAlgoList();
    await window.freeframe.setSettings({ finalizedTiming });
  });
}

// ── Volumes: one list, orphans tagged in place ───────────────────────────

let hiddenVolumeNames = [];
let hiddenProjectIds = [];
let volumes = [];
let projects = [];
let displayNames = {};

function renderHideList() {
  const host = $("settings-visible");
  host.replaceChildren();

  // Built from everything hideable, hidden or not, so an item does not
  // vanish from Settings the moment it is hidden and take its own undo
  // with it.
  const drives = volumes.map((v) => ({
    key: v.name, kind: "drive",
    // The label may be a §22e display-name override; the STORED key is
    // the real name, so renaming a drive here does not silently unhide it.
    label: displayNames[v.mountPoint] || v.name,
    hidden: hiddenVolumeNames.includes(v.name),
    orphan: false,
  }));
  const projs = projects.map((p) => ({
    key: p.id, kind: "project", label: p.name,
    hidden: hiddenProjectIds.includes(p.id), orphan: false,
  }));
  // Hidden entries that are not currently connected. They used to be a
  // whole second list; every hidden-but-connected item appeared in both,
  // and this was the only content unique to it. Tagged in place instead —
  // and filed under the group they belong to, not a third pile.
  drives.push(...hiddenVolumeNames
    .filter((n) => !volumes.some((v) => v.name === n))
    .map((n) => ({ key: n, kind: "drive", label: n, hidden: true, orphan: true })));
  projs.push(...hiddenProjectIds
    .filter((id) => !projects.some((p) => p.id === id))
    .map((id) => ({ key: id, kind: "project", label: id, hidden: true, orphan: true })));

  if (!drives.length && !projs.length) {
    host.appendChild(el("div", { class: "hide-empty", text: "Nothing to show yet." }));
    return;
  }

  // §62 — grouped rather than interleaved. A drive and a FreeFrame project
  // are different kinds of thing and the per-row "drive"/"project" tag was
  // carrying that distinction alone, in a list where the two alternated.
  const row = (it) => {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = !it.hidden;
    box.addEventListener("change", () => setHidden(it.kind, it.key, !box.checked));
    return el("label", { class: "hide-row" }, [
      box,
      el("span", { class: "hide-name", text: it.label, title: it.label }),
      it.orphan ? el("span", { class: "hide-orphan", text: "not connected" }) : null,
    ]);
  };

  for (const [title, items, empty] of [
    ["Drives", drives, "No drives connected."],
    ["Projects", projs, "No FreeFrame projects."],
  ]) {
    const group = el("div", { class: "hide-group" });
    group.appendChild(el("div", { class: "hide-group-title", text: title }));
    if (items.length) for (const it of items) group.appendChild(row(it));
    else group.appendChild(el("div", { class: "hide-empty", text: empty }));
    host.appendChild(group);
  }
}

async function setHidden(kind, key, hide) {
  const list = kind === "project" ? hiddenProjectIds : hiddenVolumeNames;
  const next = hide
    ? Array.from(new Set([...list, key]))
    : list.filter((x) => x !== key);
  if (kind === "project") hiddenProjectIds = next;
  else hiddenVolumeNames = next;
  renderHideList();
  await window.freeframe.setSettings(
    kind === "project" ? { hiddenProjectIds: next } : { hiddenVolumeNames: next },
  );
}

// ── Account tab (§64) ────────────────────────────────────────────────────
//
// The login form moved here from the main window's header. No auth plumbing
// changed: `freeframe.js` already holds one session that serves both
// Offload's project browsing and the embedded FreeFrame page's SSO. What
// moved is the UI, and main now broadcasts the result so the main window
// learns about a sign-in it did not run.

let ffStatus = { loggedIn: false };
let busyWithProjects = false;

function setLoginError(msg) {
  const box = $("ff-error");
  box.textContent = msg || "";
  box.classList.toggle("show", Boolean(msg));
}

// ── Two-factor (§198) ────────────────────────────────────────────────────
//
// One code-entry panel, driven by a promise-returning helper, serves every
// place this app asks for a 6-digit code: the login challenge, confirming
// an enrolment, and the three actions that weaken or replace a live
// enrolment. The panels live in the account tab and take it over while
// active — this window has no modal layer and does not need one.

/** Hide the normal account blocks while a 2FA panel owns the tab. */
function showAccountPanel(id) {
  for (const el of ["account-signed-out", "account-signed-in", "tfa-choose", "tfa-prompt", "tfa-backup"]) {
    $(el).hidden = true;
  }
  if (id) $(id).hidden = false;
  else renderAccount();
}

/**
 * Ask for a code. Resolves with what the user typed, or null if they back out.
 *
 * `qr`/`secret` are for the authenticator setup screen, which is the same
 * question with a picture above it rather than a different screen.
 * `extraLabel`/`onExtra` back the "resend" action an email-primary
 * challenge needs.
 *
 * §206 — `allowBackupCode` reveals a second field for the `XXXX-XXXX`
 * recovery codes. Until now this panel stripped every non-digit and refused
 * anything under six, while four of its callers told the user in so many
 * words that "a backup code works too" and `showBackupCodes` had just asked
 * them to keep ten of those safe. The app issued credentials it could not
 * accept, and the login challenge — the lockout path — was one of them.
 *
 * Still resolves with ONE string either way. A second resolve shape would
 * make every call site branch on which field produced the value, for no
 * gain: the server's `normalize_backup_code` already forgives case, spaces
 * and the dash, so the raw string is what it wants in both cases.
 *
 * Off by default, because two screens must NOT offer it: enrolment-confirm,
 * where `confirm_two_factor_setup` refuses a backup code by design (it
 * exists to prove the NEW factor works), and anywhere else a backup code is
 * not a valid answer. The web draws the same line in §205.
 */
function promptForCode({ title, description, confirmLabel = "Confirm", qr = null, secret = null, error = "", extraLabel = null, onExtra = null, allowBackupCode = false }) {
  return new Promise((resolve) => {
    $("tfa-prompt-title").textContent = title;
    $("tfa-prompt-desc").textContent = description || "";
    $("tfa-prompt-confirm").textContent = confirmLabel;
    $("tfa-prompt-code").value = "";
    const err = $("tfa-prompt-error");
    err.textContent = error || "";
    err.classList.toggle("show", Boolean(error));

    const qrEl = $("tfa-prompt-qr");
    qrEl.hidden = !qr;
    if (qr) qrEl.src = qr;
    const secretEl = $("tfa-prompt-secret");
    secretEl.hidden = !secret;
    if (secret) secretEl.textContent = `Can't scan? Enter this key: ${secret}`;

    const extra = $("tfa-prompt-extra");
    extra.hidden = !extraLabel;
    if (extraLabel) extra.textContent = extraLabel;

    // §206 — always reopen on the digits field. A panel that remembered the
    // last attempt's mode would put somebody who once used a backup code in
    // front of the wrong input every time afterwards.
    const codeField = $("tfa-prompt-code-field");
    const backupField = $("tfa-prompt-backup-field");
    const backupToggle = $("tfa-prompt-backup-toggle");
    let usingBackup = false;
    $("tfa-prompt-backup").value = "";
    const applyMode = () => {
      codeField.hidden = usingBackup;
      backupField.hidden = !usingBackup;
      backupToggle.hidden = !allowBackupCode;
      backupToggle.textContent = usingBackup
        ? "Enter a 6-digit code instead"
        : "Use a backup code instead";
      (usingBackup ? $("tfa-prompt-backup") : $("tfa-prompt-code")).focus();
    };

    showAccountPanel("tfa-prompt");
    applyMode();

    const done = (value) => {
      $("tfa-prompt-confirm").removeEventListener("click", onConfirm);
      $("tfa-prompt-cancel").removeEventListener("click", onCancel);
      $("tfa-prompt-code").removeEventListener("keydown", onKey);
      $("tfa-prompt-backup").removeEventListener("keydown", onKey);
      backupToggle.removeEventListener("click", onToggleBackup);
      extra.removeEventListener("click", onExtraClick);
      resolve(value);
    };
    const onConfirm = () => {
      if (usingBackup) {
        // Sent RAW. The server normalises, and doing it here as well would
        // mean two implementations of "what counts as the same code" — the
        // shape §205 refused on the web for the same reason.
        const backup = $("tfa-prompt-backup").value.trim();
        // Eight characters without the dash, nine with. The digits rule
        // (< 6) would have let four characters of a backup code through to
        // the server and spent an attempt on it.
        if (backup.length < 8) {
          err.textContent = "Enter your full backup code";
          err.classList.add("show");
          return;
        }
        done(backup);
        return;
      }
      const code = $("tfa-prompt-code").value.replace(/\D/g, "");
      if (code.length < 6) {
        err.textContent = "Enter the 6-digit code";
        err.classList.add("show");
        return;
      }
      done(code);
    };
    const onCancel = () => done(null);
    const onKey = (e) => { if (e.key === "Enter") onConfirm(); };
    const onToggleBackup = () => {
      usingBackup = !usingBackup;
      $("tfa-prompt-code").value = "";
      $("tfa-prompt-backup").value = "";
      err.textContent = "";
      err.classList.remove("show");
      applyMode();
    };
    const onExtraClick = async () => {
      if (!onExtra) return;
      extra.disabled = true;
      try {
        const res = await onExtra();
        err.textContent = res && res.ok === false ? res.error : "";
        err.classList.toggle("show", Boolean(res && res.ok === false));
        if (!res || res.ok !== false) {
          $("tfa-prompt-desc").textContent = "We sent a new code. Check your inbox.";
        }
      } finally {
        extra.disabled = false;
      }
    };

    $("tfa-prompt-confirm").addEventListener("click", onConfirm);
    $("tfa-prompt-cancel").addEventListener("click", onCancel);
    $("tfa-prompt-code").addEventListener("keydown", onKey);
    $("tfa-prompt-backup").addEventListener("keydown", onKey);
    backupToggle.addEventListener("click", onToggleBackup);
    extra.addEventListener("click", onExtraClick);
  });
}

/** TOTP or email. Resolves null if the user backs out. */
function chooseTwoFactorMethod(title) {
  return new Promise((resolve) => {
    $("tfa-choose-title").textContent = title;
    showAccountPanel("tfa-choose");
    const done = (value) => {
      $("tfa-pick-totp").removeEventListener("click", pickTotp);
      $("tfa-pick-email").removeEventListener("click", pickEmail);
      $("tfa-choose-cancel").removeEventListener("click", cancel);
      resolve(value);
    };
    const pickTotp = () => done("totp");
    const pickEmail = () => done("email");
    const cancel = () => done(null);
    $("tfa-pick-totp").addEventListener("click", pickTotp);
    $("tfa-pick-email").addEventListener("click", pickEmail);
    $("tfa-choose-cancel").addEventListener("click", cancel);
  });
}

/**
 * Show the codes and WAIT.
 *
 * The acknowledgement is the whole point: the codes are hashed server-side
 * the instant they are issued, so a screen that advances on its own has
 * destroyed them. Same rule the web app's enrolment enforces.
 */
function showBackupCodes(codes) {
  return new Promise((resolve) => {
    $("tfa-backup-codes").textContent = (codes || []).join("\n");
    showAccountPanel("tfa-backup");
    const done = () => {
      $("tfa-backup-done").removeEventListener("click", done);
      $("tfa-backup-copy").removeEventListener("click", copy);
      resolve();
    };
    const copy = async () => {
      try {
        await navigator.clipboard.writeText((codes || []).join("\n"));
        $("tfa-backup-copy").textContent = "Copied";
      } catch {
        /* a blocked clipboard is not worth blocking on — they are on screen */
      }
    };
    $("tfa-backup-done").addEventListener("click", done);
    $("tfa-backup-copy").addEventListener("click", copy);
  });
}

/** Enrol, from a forced first login (pendingToken) or from Settings.
 *  Returns true when the enrolment completed. */
async function runTwoFactorEnrolment({ pendingToken = null, reauthCode = null } = {}) {
  const method = await chooseTwoFactorMethod(
    pendingToken ? "Set up two-factor sign-in" : "Two-factor authentication",
  );
  if (!method) { showAccountPanel(null); return false; }

  const setup = await window.freeframe.freeframeTwoFactorSetup(pendingToken, method, reauthCode);
  if (!setup || !setup.ok) {
    showAccountPanel(null);
    setTwoFactorError((setup && setup.error) || "Could not start setup.");
    return false;
  }

  let error = "";
  for (;;) {
    const code = await promptForCode({
      title: method === "totp" ? "Scan and confirm" : "Confirm your email",
      description: method === "totp"
        ? "Scan this with your authenticator app, then enter the 6-digit code it shows."
        : (setup.emailCodeSent
          ? "We sent a 6-digit code to your email address."
          : "A code was already sent to your email address — check your inbox."),
      confirmLabel: "Turn on two-factor",
      qr: method === "totp" ? setup.qrCodeDataUri : null,
      secret: method === "totp" ? setup.secret : null,
      error,
    });
    if (!code) { showAccountPanel(null); return false; }

    const res = await window.freeframe.freeframeConfirmTwoFactorSetup(pendingToken, code);
    if (!res || !res.ok) { error = (res && res.error) || "Invalid code."; continue; }

    await showBackupCodes(res.backupCodes);
    return true;
  }
}

/** Complete a login that stopped at the second factor. */
async function runTwoFactorChallenge(challenge) {
  if (challenge.setupRequired) {
    // No method chosen yet — this account has never enrolled and the
    // instance requires it, so enrolment IS the way through the gate.
    return runTwoFactorEnrolment({ pendingToken: challenge.pendingToken });
  }

  const byEmail = challenge.method === "email";
  let error = "";
  for (;;) {
    const code = await promptForCode({
      title: byEmail ? "Check your email" : "Enter your code",
      description: byEmail
        ? (challenge.emailCodeSent
          ? "We sent a 6-digit code to your email address."
          : "Enter the 6-digit code sent to your email address.")
        : "Open your authenticator app and enter the 6-digit code. A backup code works too.",
      confirmLabel: "Verify",
      error,
      // §206 — the lockout path. This screen has promised "a backup code
      // works too" since §198 while the field threw the letters away.
      allowBackupCode: true,
      extraLabel: byEmail ? "Resend code" : null,
      onExtra: byEmail
        ? () => window.freeframe.freeframeSendTwoFactorEmailFallback(challenge.pendingToken)
        : null,
    });
    if (!code) { showAccountPanel(null); return false; }

    const res = await window.freeframe.freeframeVerifyTwoFactor(challenge.pendingToken, code);
    if (!res || !res.ok) { error = (res && res.error) || "Invalid code."; continue; }
    return true;
  }
}

function setTwoFactorError(msg) {
  const box = $("tfa-error");
  box.textContent = msg || "";
  box.classList.toggle("show", Boolean(msg));
}

function renderAccount() {
  const inn = ffStatus.loggedIn;
  $("account-signed-out").hidden = inn;
  $("account-signed-in").hidden = !inn;
  if (inn) {
    // §197 put these on /auth/me, so they arrive with the user object and
    // need no call of their own.
    const on = Boolean(ffStatus.user?.two_factor_enabled);
    const method = ffStatus.user?.two_factor_method;
    $("tfa-state").textContent = on
      ? `On, using ${method === "email" ? "email" : "an authenticator app"}. You'll be asked for a code each time you sign in.`
      : "Off. A second step at sign-in means a stolen password is not enough on its own.";
    $("tfa-enable").hidden = on;
    $("tfa-change").hidden = !on;
    $("tfa-regen").hidden = !on;
    $("tfa-disable").hidden = !on;

    // §206 — the instance-wide requirement removes the off switch, and says
    // so BEFORE the user types a code. §205 made `disable_two_factor` answer
    // 403; without this the desktop would render that as a red line after a
    // code had already been entered, which is the worst moment to learn it.
    //
    // DISABLED, not hidden: a control that vanishes leaves the user hunting
    // for it, a dead one with a sentence beside it answers the question on
    // the spot (CLAUDE.md). The web draws the same button the same way.
    //
    // Change method and regenerate stay enabled: neither removes the
    // protection, and blocking them would strand somebody on a factor they
    // have lost.
    //
    // `two_factor_required` comes from /auth/me (§206), which answers
    // "does the policy apply to ME" rather than "does this instance have a
    // policy" — the two coincide today and stop coinciding when the rule
    // grows a per-role form. The server's 403 remains the rule; this is the
    // courtesy.
    const blocked = Boolean(ffStatus.user?.two_factor_required);
    $("tfa-disable").disabled = on && blocked;
    $("tfa-disable-blocked").hidden = !(on && blocked);

    $("account-who").textContent =
      ffStatus.user?.name || ffStatus.user?.email || "Signed in";
    $("account-where").textContent = ffStatus.baseUrl || "";
    // Signing out mid-upload would invalidate the token an in-flight
    // FreeFrame job is using. Same rule the header button enforced.
    $("ff-logout").disabled = busyWithProjects;
    $("account-busy").hidden = !busyWithProjects;
  } else {
    // Shown the way the browser's address bar shows it; the sign-in path
    // finds the API under it (server-url.js), so nobody has to know about /api.
    $("ff-url").value = (ffStatus.baseUrl || "https://frame.yon.studio/api").replace(/\/api\/?$/, "");
    // The server ended the session (password or 2FA changed elsewhere):
    // say so, the way the web app's sign-out notice does.
    if (ffStatus.signedOutReason) setLoginError(ffStatus.signedOutReason);
  }
}

async function refreshBusy() {
  try {
    const jobs = (await window.freeframe.listJobs()) || [];
    busyWithProjects = jobs.some((j) =>
      (j.status === "running" || j.status === "queued")
      && [j.sourcePath, ...(j.destPaths || [])].some((p) => p && p.startsWith("freeframe://")));
  } catch { busyWithProjects = false; }
}

$("ff-submit").addEventListener("click", async () => {
  const email = $("ff-email").value.trim();
  const password = $("ff-pass").value;
  const baseUrl = $("ff-url").value.trim();
  if (!email || !password) { setLoginError("Email and password are required."); return; }
  const btn = $("ff-submit");
  btn.disabled = true; btn.textContent = "Signing in…";
  setLoginError("");
  try {
    const res = await window.freeframe.freeframeLogin(email, password, baseUrl);
    if (!res || !res.ok) { setLoginError((res && res.error) || "Sign-in failed."); return; }
    // Never leave the password sitting in a live DOM node.
    $("ff-pass").value = "";

    // §198 — the password was right but the login is not finished. Nothing
    // was stored by main in this case, so there is no half-signed-in state
    // to unwind: either the challenge completes or we are exactly where we
    // started.
    await finishSignIn(res);
  } finally {
    btn.disabled = false; btn.textContent = "Sign in";
  }
});
// A sign-in or a server-side sign-out that this window did not run.
window.freeframe.onAccountChanged((st) => {
  ffStatus = st || { loggedIn: false };
  renderAccount();
});

// Finishing any sign-in, by password or by emailed code: the same 2FA
// gate and the same tail, so the two paths can't drift.
async function finishSignIn(res) {
  if (res.requiresTwoFactor) {
    const done = await runTwoFactorChallenge(res);
    if (!done) {
      showAccountPanel(null);
      setLoginError("Sign-in needs your second factor to finish.");
      return false;
    }
  }
  ffStatus = await window.freeframe.freeframeStatus();
  showAccountPanel(null);
  renderAccount();
  await loadProjectsForHideList();
  return true;
}

$("ff-code-login").addEventListener("click", async () => {
  const email = $("ff-email").value.trim();
  const baseUrl = $("ff-url").value.trim();
  if (!email) { setLoginError("Enter your email address first."); $("ff-email").focus(); return; }
  const btn = $("ff-code-login");
  btn.disabled = true;
  setLoginError("");
  try {
    const sent = await window.freeframe.freeframeSendLoginCode(email, baseUrl);
    if (!sent || !sent.ok) { setLoginError((sent && sent.error) || "Couldn't send a code."); return; }
    let error = "";
    for (;;) {
      const code = await promptForCode({
        title: "Check your email",
        description: `If ${email} has a FreeFrame account, we sent it a 6-digit sign-in code.`,
        confirmLabel: "Sign in",
        error,
        extraLabel: "Resend code",
        onExtra: () => window.freeframe.freeframeSendLoginCode(email, baseUrl),
      });
      if (!code) { showAccountPanel(null); return; }
      const res = await window.freeframe.freeframeLoginWithCode(email, code);
      if (!res || !res.ok) { error = (res && res.error) || "That code didn't work."; continue; }
      await finishSignIn(res);
      return;
    }
  } finally {
    btn.disabled = false;
  }
});

$("ff-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") $("ff-submit").click(); });
$("ff-email").addEventListener("keydown", (e) => { if (e.key === "Enter") $("ff-pass").focus(); });

$("ff-logout").addEventListener("click", async () => {
  await refreshBusy();
  if (busyWithProjects) { renderAccount(); return; }
  ffStatus = await window.freeframe.freeframeLogout();
  projects = [];
  renderAccount();
  renderHideList();
});

// Each of these three changes or removes what the account answers to, so
// each asks for a current code first. "Change method" is the one that looks
// harmless and is the most destructive — §194b makes the server refuse it
// without proof, and this is the place a UI forgets to collect it.

/**
 * Whether the signed-in user's second factor is email (§206).
 *
 * Read from the live status rather than remembered, because "change method"
 * can make it stale inside one session.
 */
function reauthNeedsMail() {
  return Boolean(
    ffStatus && ffStatus.user &&
    ffStatus.user.two_factor_enabled &&
    ffStatus.user.two_factor_method === "email",
  );
}

/**
 * Ask for a current code before a change to the 2FA settings (§206).
 *
 * One opener for disable / regenerate / change-method, so the three cannot
 * drift on whether they mail a code, whether they accept a backup code, or
 * what they tell the user to look for — which is exactly how the web ended
 * up with three dialogs saying "open your authenticator" to people who had
 * never set one up.
 *
 * The send is best-effort: a failed mail must not block the panel, because a
 * backup code is a perfectly good way through it and §206 just made those
 * typeable.
 */
async function promptForReauthCode({ title, description, confirmLabel }) {
  const byEmail = reauthNeedsMail();
  let notice = description;
  if (byEmail) {
    const sent = await window.freeframe.freeframeSendTwoFactorReauthCode(false);
    notice = sent && sent.ok === false
      ? "We could not send a code just now — you can use a backup code instead."
      : "Enter the code we emailed you. A backup code works too.";
  }
  return promptForCode({
    title,
    description: notice,
    confirmLabel,
    allowBackupCode: true,
    extraLabel: byEmail ? "Send it again" : null,
    onExtra: byEmail
      ? () => window.freeframe.freeframeSendTwoFactorReauthCode(true)
      : null,
  });
}

$("tfa-enable").addEventListener("click", async () => {
  setTwoFactorError("");
  const done = await runTwoFactorEnrolment({});
  ffStatus = await window.freeframe.freeframeStatus();
  showAccountPanel(null);
  if (done) setTwoFactorError("");
});

$("tfa-change").addEventListener("click", async () => {
  setTwoFactorError("");
  const reauth = await promptForReauthCode({
    title: "Confirm it's you",
    // §206 — the TOTP wording. An email user gets the mailed-code sentence
    // from promptForReauthCode instead; one string for both is how somebody
    // was told to open an authenticator they never set up.
    description: "Open your authenticator app and enter the 6-digit code before setting up a new one. A backup code works too.",
    confirmLabel: "Continue",
  });
  if (!reauth) { showAccountPanel(null); return; }
  await runTwoFactorEnrolment({ reauthCode: reauth });
  ffStatus = await window.freeframe.freeframeStatus();
  showAccountPanel(null);
});

$("tfa-regen").addEventListener("click", async () => {
  setTwoFactorError("");
  const code = await promptForReauthCode({
    title: "Replace your backup codes",
    description: "Open your authenticator app and enter the 6-digit code. Your existing backup codes stop working as soon as new ones are issued.",
    confirmLabel: "Replace",
  });
  if (!code) { showAccountPanel(null); return; }
  const res = await window.freeframe.freeframeRegenerateBackupCodes(code);
  if (!res || !res.ok) {
    showAccountPanel(null);
    setTwoFactorError((res && res.error) || "Could not replace the codes.");
    return;
  }
  await showBackupCodes(res.backupCodes);
  showAccountPanel(null);
});

$("tfa-disable").addEventListener("click", async () => {
  setTwoFactorError("");
  const code = await promptForReauthCode({
    title: "Turn off two-factor authentication",
    description: "Open your authenticator app and enter the 6-digit code. A backup code works too.",
    confirmLabel: "Turn off",
  });
  if (!code) { showAccountPanel(null); return; }
  const res = await window.freeframe.freeframeDisableTwoFactor(code);
  ffStatus = await window.freeframe.freeframeStatus();
  showAccountPanel(null);
  if (!res || !res.ok) setTwoFactorError((res && res.error) || "Could not turn it off.");
});

async function loadProjectsForHideList() {
  try {
    if (ffStatus.loggedIn) {
      // Returns { ok, projects }, not a bare array.
      const res = await window.freeframe.freeframeProjects();
      projects = res && res.ok ? (res.projects || []) : [];
    } else {
      projects = [];
    }
  } catch { projects = []; }
  renderHideList();
}

// ── Presets tab wiring ───────────────────────────────────────────────────

$("preset-new").addEventListener("click", () => window.PresetEditor.startNew());
// §62 — Delete lives beside Save now, and only exists for a preset that
// has actually been saved: there is nothing to delete about a draft.
$("preset-delete").addEventListener("click", async () => {
  await window.PresetEditor.deleteCurrent();
});
// One timer, cancelled and restarted per save. Without this an earlier
// save's pending clear wipes a LATER message — so a refusal shown within
// 2.5s of a successful save vanished almost immediately, which is exactly
// the moment someone is most likely to be iterating on a pattern.
let saveNoteTimer = null;
$("preset-save").addEventListener("click", async () => {
  const res = await window.PresetEditor.save();
  const note = $("preset-saved");
  note.textContent = res.ok ? "Saved" : res.error;
  note.style.color = res.ok ? "var(--status-success)" : "var(--status-error)";
  clearTimeout(saveNoteTimer);
  saveNoteTimer = setTimeout(() => { note.textContent = ""; }, 2500);
});

// ── Load ─────────────────────────────────────────────────────────────────

async function loadSettings() {
  const s = (await window.freeframe.getSettings()) || {};
  hiddenVolumeNames = s.hiddenVolumeNames || [];
  hiddenProjectIds = s.hiddenProjectIds || [];
  // A stored id that no longer exists must not leave the list with nothing
  // selected — fall back to whatever main calls the default.
  const known = algorithms.some((a) => a.id === s.liveChecksumAlgo);
  algorithm = known
    ? s.liveChecksumAlgo
    : builtInAlgo || (algorithms[0] || {}).id || null;
  // Same staleness guard for the finalized tier. Empty is legitimate here
  // and means "follow live", so it is left empty rather than pinned.
  finalizedAlgorithm = algorithms.some((a) => a.id === s.finalizedChecksumAlgo)
    ? s.finalizedChecksumAlgo
    : null;
  finalizedTiming = s.finalizedTiming || "off";
  // Set BEFORE the render that reads it: renderAlgoList() enables the
  // controls only when this is true.
  settingsLoaded = true;
  renderAlgoList();
  renderHideList();
  // §72 — the Daily overview's day boundary. Saved on change like the
  // algorithm above: this window has no Cancel, so a deferred save would
  // only invite closing it and losing the change.
  $("settings-day-boundary").value = s.dayBoundary || "00:00";
  // §213 — only an explicit false is off, matching settings.js's
  // normalisation: an absent field means never configured, which is on.
  //
  // §216 — set, THEN enabled. The owner's first launch showed this
  // unticked while the stored value was on (§213's default), and ticking
  // it in that state would have written `true` over a value the window had
  // never read. Disabled-until-loaded makes that unreachable rather than
  // unlikely.
  const auto = $("settings-auto-resume");
  auto.checked = s.autoResumeUploads !== false;
  auto.disabled = false;
  const peerVisible = $("settings-peer-visible");
  peerVisible.checked = s.peerVisible !== false;
  peerVisible.disabled = false;
  const peerRelay = $("settings-peer-relay");
  peerRelay.checked = s.peerAllowRelay === true;
  peerRelay.disabled = false;
  $("settings-day-boundary").disabled = false;
}

/**
 * §216 — a slow call that must not hold up the window, or take it down.
 *
 * The settings pane reads a local JSON file. Volumes walk /Volumes, which
 * on a real machine includes network mounts (the owner's has an SMB share
 * at /Volumes/Ichi), and the account pane touches the server. Before this,
 * init awaited all of those BEFORE applying settings, so the window sat
 * showing raw HTML for as long as the slowest one took.
 *
 * Two guarantees, both needed:
 *   - a timeout, so a hung mount or an unreachable server degrades to a
 *     known fallback rather than to an unfinished window;
 *   - a swallowed rejection, so one failing call cannot abort the rest of
 *     init. The module-level listeners below are registered outside the
 *     init sequence for exactly this reason; this applies the same rule
 *     INSIDE it.
 *
 * 5s is the ceiling: long enough that a slow-but-working SMB mount still
 * answers, short enough that nobody watches a stale pane for longer.
 */
const SLOW_CALL_TIMEOUT_MS = 5000;

function withTimeout(label, run, fallback, ms = SLOW_CALL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      console.warn(`[settings] ${label} timed out after ${ms}ms — using the fallback`);
      finish(fallback);
    }, ms);
    Promise.resolve()
      .then(run)
      .then((value) => { clearTimeout(timer); finish(value === undefined ? fallback : value); })
      .catch((err) => {
        clearTimeout(timer);
        console.warn(`[settings] ${label} failed — using the fallback:`, err);
        finish(fallback);
      });
  });
}

/**
 * §216 — SETTINGS FIRST, and never behind anything that can be slow.
 *
 * The order this replaces was:
 *
 *   getAlgorithms → listVolumes → getDisplayNames → freeframeStatus
 *   → refreshBusy → renderAccount → wireChecksumControls → loadSettings
 *
 * with every arrow an `await`. `loadSettings()` is where the checksum
 * dropdowns get their options and the auto-resume checkbox gets its stored
 * value, so until the four calls in front of it had all resolved, the
 * window showed its raw HTML: empty `<select>`s and an unticked checkbox,
 * on a machine where §213's stored default is ON. `listVolumes()` walks
 * /Volumes — an SMB mount on the owner's machine — and `freeframeStatus()`
 * may touch the network, so "until" was seconds, every launch.
 *
 * Worse than looking wrong: the controls were live. Ticking the checkbox in
 * that window writes a value over a setting the window has not read.
 *
 * So the two phases are now independent, and the settings phase does not
 * await the slow one. Settings come from a local file and must never wait
 * on a network volume or on the server.
 */
(async () => {
  // ── Phase 1: local only. Nothing here touches a volume or the network.
  //
  // getAlgorithms is main-process constant data (it returns
  // { algorithms, default }, not a bare array) and getSettings reads one
  // JSON file in userData. Both are effectively instant, and both are
  // REQUIRED before anything can be rendered truthfully — loadSettings
  // validates the stored algorithm id against the list.
  const settingsReady = (async () => {
    const algoInfo = await withTimeout("getAlgorithms", () => window.freeframe.getAlgorithms(), {});
    algorithms = algoInfo.algorithms || [];
    builtInAlgo = algoInfo.default || null;

    // Listeners before the first render, so a change made immediately
    // after the pane appears is not dropped. Registering them once here
    // rather than inside renderAlgoList(), which re-runs on every
    // broadcast and would stack a new listener each time.
    wireChecksumControls();
    // This is the call that puts stored values on screen and takes the
    // controls out of their disabled state. Nothing slow precedes it.
    await loadSettings();
  })();

  // ── Phase 2: the slow half, started in parallel and bounded.
  //
  // Each call has its own timeout and fallback, so one hung mount cannot
  // strand the others, and a rejection cannot abort init.
  const slowReady = (async () => {
    volumes = await withTimeout("listVolumes", () => window.freeframe.listVolumes(), []);
    displayNames = await withTimeout("getDisplayNames", () => window.freeframe.getDisplayNames(), {});
    ffStatus = await withTimeout(
      "freeframeStatus", () => window.freeframe.freeframeStatus(), { loggedIn: false });
    // Already try/caught internally; wrapped for the timeout, and because
    // "no answer" and "no project jobs running" are the same decision.
    await withTimeout("refreshBusy", () => refreshBusy(), undefined);
    renderAccount();
    // Needs ffStatus, so it belongs here rather than in phase 1. It calls
    // renderHideList() itself, which is what folds the volumes and
    // projects into the list loadSettings() first drew empty.
    await loadProjectsForHideList();
  })();

  // Awaited rather than fired and forgotten, so a failure in either shows
  // up as an unhandled rejection in the console rather than nowhere. Both
  // already swallow their own faults, so neither can reject in practice —
  // but a future edit that introduces one should be visible.
  await settingsReady;

  // The preset editor and the About line are independent of both phases.
  await window.PresetEditor.init({
    onSelectionChange: (savedPresetOpen) => { $("preset-delete").hidden = !savedPresetOpen; },
  });
  const info = await withTimeout("appInfo", () => window.freeframe.appInfo(), null);
  if (info) {
    $("settings-logs-path").textContent = info.logsPath;
    $("settings-about").textContent = `FreeFrame Desktop ${info.version} · Electron ${info.electron}`;
  }

  await slowReady;
})();

// Registered at module level, NOT inside the load above: anything in that
// sequence that rejects would otherwise take the live updates with it, and
// a window that silently stops following the app is worse than one that
// fails to finish loading visibly.
//
// The preset store can change from elsewhere too — deleting the active
// preset from the main window's selector, for instance. reloadPresets()
// keeps the open draft unless the store no longer has it, so this cannot
// clobber an edit in progress.
window.freeframe.onPresetsChanged(() => { void window.PresetEditor.reload(); });
// A drive plugged in while this window is open belongs in the list.
window.freeframe.onVolumesChanged((v) => { volumes = v; renderHideList(); });
// Settings can be written from either window, so this one follows the
// broadcast rather than assuming it is the only writer.
window.freeframe.onSettingsChanged((s) => {
  hiddenVolumeNames = s.hiddenVolumeNames || [];
  hiddenProjectIds = s.hiddenProjectIds || [];
  const known = algorithms.some((a) => a.id === s.liveChecksumAlgo);
  if (known) algorithm = s.liveChecksumAlgo;
  finalizedAlgorithm = algorithms.some((a) => a.id === s.finalizedChecksumAlgo)
    ? s.finalizedChecksumAlgo
    : null;
  finalizedTiming = s.finalizedTiming || "off";
  const autoResume = $("settings-auto-resume");
  if (autoResume) autoResume.checked = s.autoResumeUploads !== false;
  const peerVisible = $("settings-peer-visible");
  if (peerVisible) peerVisible.checked = s.peerVisible !== false;
  const peerRelay = $("settings-peer-relay");
  if (peerRelay) peerRelay.checked = s.peerAllowRelay === true;
  renderAlgoList();
  renderHideList();
});

$("settings-open-logs").addEventListener("click", () => window.freeframe.openLogsFolder());

$("settings-day-boundary").addEventListener("change", async () => {
  const el = $("settings-day-boundary");
  const saved = await window.freeframe.setSettings({ dayBoundary: el.value });
  // Echoed back from main rather than trusted: an unparseable value falls
  // back to the default there, and the field must show what was stored.
  el.value = saved.dayBoundary;
});

$("settings-auto-resume").addEventListener("change", async () => {
  const el = $("settings-auto-resume");
  const saved = await window.freeframe.setSettings({ autoResumeUploads: el.checked });
  el.checked = saved.autoResumeUploads !== false;
});

$("settings-peer-visible").addEventListener("change", async () => {
  const el = $("settings-peer-visible");
  const saved = await window.freeframe.setSettings({ peerVisible: el.checked });
  el.checked = saved.peerVisible !== false;
});

$("settings-peer-relay").addEventListener("change", async () => {
  const el = $("settings-peer-relay");
  const saved = await window.freeframe.setSettings({ peerAllowRelay: el.checked });
  el.checked = saved.peerAllowRelay === true;
});
