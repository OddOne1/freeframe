// Direct machine transfers — the "Machines" panel, the incoming-request
// prompt and the safety-code check.
//
// Every name shown here (people, machines, files) comes from another
// machine or the server, so it is only ever set with textContent, never
// innerHTML. Icons are the one innerHTML, and they are build-time static
// markup from icons.js.
(function () {
  "use strict";
  const api = window.freeframe;
  if (!api || !api.peersStatus) return;

  const fmt = (n) => (window.ByteUnits ? window.ByteUnits.formatBytes(n) : `${n} B`);
  let snap = { enabled: false, peers: [], transfers: [] };
  const promptQueue = [];
  let prompting = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function ico(name) {
    const s = el("span", "icon");
    s.innerHTML = (window.FF_ICONS && window.FF_ICONS[name]) || "";
    return s;
  }
  const $ = (id) => document.getElementById(id);

  const ROUTE = {
    lan: ["Same network", "wifi"],
    internet: ["Direct over internet", "globe"],
    relay: ["Encrypted relay", "shieldCheck"],
  };
  const STATE = {
    connecting: "Connecting…",
    "waiting-accept": "Waiting for them to accept…",
    transferring: "Transferring",
    done: "Done — verified",
    failed: "Failed",
    declined: "Declined",
    cancelled: "Cancelled",
  };

  // ── header button ──────────────────────────────────────────────────────
  const btn = $("machines-btn");
  const badge = $("machines-badge");
  btn.addEventListener("click", () => openPanel());

  function renderButton() {
    const others = snap.peers.length;
    badge.textContent = String(others);
    badge.hidden = !snap.enabled || others === 0;
    btn.classList.toggle("attention", promptQueue.length > 0 || Boolean(prompting));
    btn.title = snap.enabled
      ? `${others} colleague machine${others === 1 ? "" : "s"} online`
      : snap.reason || "Machine transfers";
  }

  // ── panel ──────────────────────────────────────────────────────────────
  const backdrop = $("machines-backdrop");
  $("machines-close").addEventListener("click", () => backdrop.classList.remove("open"));
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) backdrop.classList.remove("open");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && backdrop.classList.contains("open")) backdrop.classList.remove("open");
  });

  function openPanel() {
    renderPanel();
    backdrop.classList.add("open");
  }

  function renderPanel() {
    const self = $("machines-self");
    self.textContent = "";
    if (!snap.enabled) {
      self.appendChild(el("div", "m-note", snap.reason || "Machine transfers are off."));
    } else {
      const line = el("div", "m-self");
      line.appendChild(ico("peer"));
      line.appendChild(el("span", null, `This Mac: ${snap.deviceName || ""}`));
      line.appendChild(el("span", "m-dim", " · visible to colleagues"));
      self.appendChild(line);
      if (!snap.allowRelay) {
        self.appendChild(
          el(
            "div",
            "m-note",
            "Machines that can't reach each other directly (strict firewalls) need the encrypted relay — turn it on in Settings › Machines if a send can't connect.",
          ),
        );
      }
    }

    const list = $("machines-list");
    list.textContent = "";
    if (snap.enabled && !snap.peers.length) {
      list.appendChild(el("div", "m-empty", "No colleague machines online right now. They appear here when someone opens FreeFrame Desktop while signed in to the same server."));
    }
    for (const p of snap.peers) list.appendChild(peerRow(p));

    const tl = $("machines-transfers");
    tl.textContent = "";
    const ts = [...snap.transfers].sort((a, b) => b.startedAt - a.startedAt);
    $("machines-transfers-head").hidden = !ts.length;
    for (const t of ts) tl.appendChild(transferRow(t));
  }

  function peerRow(p) {
    const row = el("div", "m-peer");
    row.appendChild(ico("peer"));
    const who = el("div", "m-who");
    who.appendChild(el("div", "m-name", p.device_name));
    who.appendChild(el("div", "m-dim", `${p.user_name}${p.is_self_user ? " (you)" : ""} · ${p.user_email}`));
    row.appendChild(who);
    const ver = el("button", `m-verify ${p.verified ? "ok" : ""}`);
    ver.appendChild(ico(p.verified ? "shieldCheck" : "shieldAlert"));
    ver.appendChild(el("span", null, p.verified ? "Verified" : "Verify"));
    ver.title = p.verified
      ? "You compared safety codes with this machine. Click to review or remove."
      : "Compare a safety code with this person once, so nobody can impersonate their machine.";
    ver.addEventListener("click", () => showVerify(p));
    row.appendChild(ver);
    const send = el("button", "primary m-send");
    send.appendChild(ico("send"));
    send.appendChild(el("span", null, "Send…"));
    send.addEventListener("click", async () => {
      send.disabled = true;
      const r = await api.peersSend(p.device_id);
      send.disabled = false;
      if (!r.ok && !r.canceled) toast(r.error || "Couldn't start the send.");
    });
    row.appendChild(send);
    return row;
  }

  function transferRow(t) {
    const row = el("div", `m-transfer s-${t.state}`);
    const head = el("div", "m-thead");
    head.appendChild(ico(t.role === "send" ? "send" : "download"));
    const who = t.peer ? `${t.peer.userName} — ${t.peer.deviceName}` : "Unknown machine";
    head.appendChild(el("span", "m-name", `${t.role === "send" ? "To" : "From"} ${who}`));
    head.appendChild(el("span", "m-dim", ` · ${t.fileCount} file${t.fileCount === 1 ? "" : "s"}, ${fmt(t.totalBytes)}`));
    head.appendChild(el("span", "spacer"));
    if (t.route && ROUTE[t.route]) {
      const r = el("span", `m-route r-${t.route}`);
      r.appendChild(ico(ROUTE[t.route][1]));
      r.appendChild(el("span", null, ROUTE[t.route][0]));
      head.appendChild(r);
    }
    row.appendChild(head);

    const pct = t.totalBytes ? Math.min(100, (t.doneBytes / t.totalBytes) * 100) : t.state === "done" ? 100 : 0;
    const bar = el("div", "m-bar");
    const fill = el("div", "m-fill");
    fill.style.width = `${pct.toFixed(1)}%`;
    bar.appendChild(fill);
    row.appendChild(bar);

    const foot = el("div", "m-tfoot");
    let status = STATE[t.state] || t.state;
    if (t.state === "transferring") status = `${fmt(t.doneBytes)} of ${fmt(t.totalBytes)}`;
    if (t.resumedBytes && t.state !== "done") status += ` (resumed from ${fmt(t.resumedBytes)})`;
    foot.appendChild(el("span", t.state === "failed" ? "m-err" : "m-dim", t.error ? `${status}: ${t.error}` : status));
    foot.appendChild(el("span", "spacer"));
    const live = ["connecting", "waiting-accept", "transferring"].includes(t.state);
    if (live) {
      const c = el("button", null, "Cancel");
      c.addEventListener("click", () => api.peersCancel(t.sid));
      foot.appendChild(c);
    } else if (t.role === "receive" && t.destDir && t.filesOk) {
      const s = el("button", null, "Show in Finder");
      s.addEventListener("click", () => api.peersReveal(t.sid));
      foot.appendChild(s);
    }
    row.appendChild(foot);
    if (t.filesFailed && t.filesFailed.length) {
      const ul = el("ul", "m-fails");
      for (const f of t.filesFailed.slice(0, 5)) ul.appendChild(el("li", null, `${f.rel}: ${f.reason}`));
      row.appendChild(ul);
    }
    return row;
  }

  // ── safety code ────────────────────────────────────────────────────────
  const vBackdrop = $("verify-backdrop");
  function showVerify(p) {
    $("verify-who").textContent = `${p.user_name} — ${p.device_name}`;
    $("verify-code").textContent = p.safetyCode;
    $("verify-state").textContent = p.verified
      ? "You already confirmed this code. Remove the check if this machine was reinstalled or given to someone else."
      : `Call or message ${p.user_name} and ask them to open Machines › Verify for this Mac. If both screens show the same 20 digits, nobody can be sitting in between.`;
    const yes = $("verify-yes");
    const no = $("verify-no");
    yes.textContent = p.verified ? "Keep verified" : "The codes match";
    no.textContent = p.verified ? "Remove verification" : "Cancel";
    yes.onclick = async () => {
      if (!p.verified) await api.peersVerify(p.device_id, true);
      vBackdrop.classList.remove("open");
    };
    no.onclick = async () => {
      if (p.verified) await api.peersVerify(p.device_id, false);
      vBackdrop.classList.remove("open");
    };
    vBackdrop.classList.add("open");
  }

  // ── incoming ───────────────────────────────────────────────────────────
  const iBackdrop = $("incoming-backdrop");
  function nextPrompt() {
    if (prompting || !promptQueue.length) return renderButton();
    prompting = promptQueue.shift();
    const t = prompting;
    $("incoming-title").textContent = `${t.peer.userName} wants to send you files`;
    $("incoming-body").textContent = `${t.fileCount} file${t.fileCount === 1 ? "" : "s"}, ${fmt(t.totalBytes)}, from ${t.peer.deviceName} (${t.peer.userEmail}).`;
    const files = $("incoming-files");
    files.textContent = "";
    for (const f of (t.files || []).slice(0, 8)) {
      const li = el("li");
      li.appendChild(el("span", null, f.rel));
      li.appendChild(el("span", "m-dim", ` ${fmt(f.size)}`));
      files.appendChild(li);
    }
    if (t.fileCount > 8) files.appendChild(el("li", "m-dim", `…and ${t.fileCount - 8} more`));
    const unverified = !t.peer.verified;
    $("incoming-verify").hidden = !unverified;
    $("incoming-code").textContent = t.peer.safetyCode || "";
    $("incoming-ack").checked = false;
    iBackdrop.classList.add("open");
    renderButton();
  }
  async function answer(accept) {
    const t = prompting;
    if (!t) return;
    if (accept && !t.peer.verified && $("incoming-ack").checked) {
      await api.peersVerify(t.peer.deviceId, true);
    }
    const r = await api.peersRespond(t.sid, accept);
    if (accept && r && r.canceled) return; // folder picker dismissed: keep asking
    if (r && !r.ok && r.error) toast(r.error);
    iBackdrop.classList.remove("open");
    prompting = null;
    nextPrompt();
    if (accept) openPanel();
  }
  $("incoming-accept").addEventListener("click", () => answer(true));
  $("incoming-decline").addEventListener("click", () => answer(false));

  // ── toast ──────────────────────────────────────────────────────────────
  let toastTimer = null;
  function toast(msg) {
    const t = $("machines-toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 6000);
  }

  // ── wiring ─────────────────────────────────────────────────────────────
  function apply(next) {
    snap = next || snap;
    renderButton();
    if (backdrop.classList.contains("open")) renderPanel();
    // A prompt whose request ended (sender cancelled, timed out) closes.
    if (prompting) {
      const live = snap.transfers.find((x) => x.sid === prompting.sid);
      if (!live || live.state !== "waiting-accept") {
        iBackdrop.classList.remove("open");
        prompting = null;
        nextPrompt();
      }
    }
  }

  api.onPeersChanged((ev) => {
    if (ev.kind === "changed") apply(ev.snapshot);
    else if (ev.kind === "incoming") {
      promptQueue.push(ev.transfer);
      nextPrompt();
    }
  });
  api.peersStatus().then((s) => {
    apply(s);
    for (const t of s.transfers || []) {
      if (t.role === "receive" && t.state === "waiting-accept") promptQueue.push(t);
    }
    nextPrompt();
  });

  window.FFMachines = { open: openPanel };
})();
