"use client";

import * as React from "react";
import useSWR from "swr";
import {
  ArrowUpFromLine, CheckCircle2, KeyRound, Link2, Loader2, RefreshCw, Server, Unlink,
} from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useFormatBytes } from "@/hooks/use-byte-units";

// ─── Server sync (satellite → primary backup) ───────────────────────────────
// One tab for both kinds of server. On a PRIMARY: make a pairing code, see
// satellites, approve the projects they want to back up. On a SATELLITE:
// pair once, choose where each project goes, watch files go across, and see
// when a project is safe to wipe. See docs/server-sync.md and
// apps/api/routers/sync_admin.py.

type LinkStatus = "pending" | "approved" | "rejected";

interface Progress {
  files: Record<string, number>;
  bytes_total: number;
  bytes_backed_up: number;
  bytes_sent: number;
  safe_to_wipe: boolean;
}

interface SyncLink {
  id: string;
  satellite_project_id: string;
  satellite_project_name: string;
  requested_primary_project_id: string | null;
  requested_new_name: string | null;
  primary_project_id: string | null;
  primary_project_name: string | null;
  status: LinkStatus;
  decided_by_name: string | null;
  progress?: Progress;
}

interface OutgoingFile {
  id: string;
  filename: string | null;
  status: string;
  size_bytes: number | null;
  bytes_sent: number;
  attempts: number;
  last_error: string | null;
}

interface Peer {
  id: string;
  name: string;
  base_url: string | null;
  fingerprint: string;
  last_contact_at: string | null;
  last_error: string | null;
}

interface SyncStatus {
  fingerprint: string;
  primary:
    | (Peer & {
        projects: { id: string; name: string; link: SyncLink | null }[];
        current_file: OutgoingFile | null;
        problems: OutgoingFile[];
      })
    | null;
  satellites: (Peer & { links: SyncLink[]; files: Record<string, number> })[];
}

const inputClass =
  "h-8 w-full rounded-md border border-border bg-bg-secondary px-2 text-xs text-text-primary focus:outline-none focus:border-border-focus";

function errorText(err: unknown): string {
  // lib/api already turns a structured {code, message} detail into its message.
  if (err instanceof ApiError) return err.detail;
  return err instanceof Error ? err.message : "Something went wrong";
}

function when(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return d.toLocaleString();
}

function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-bg-secondary p-4 space-y-3">
      <div className="flex items-center gap-2">
        {icon}
        <h2 className="text-sm font-semibold text-text-primary">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function StatusPill({ tone, children }: { tone: "success" | "warning" | "error" | "info" | "muted"; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
        tone === "success" && "bg-status-success/10 text-status-success",
        tone === "warning" && "bg-status-warning/10 text-status-warning",
        tone === "error" && "bg-status-error/10 text-status-error",
        tone === "info" && "bg-status-info/10 text-status-info",
        tone === "muted" && "bg-bg-tertiary text-text-tertiary",
      )}
    >
      {children}
    </span>
  );
}

// ─── Satellite: pair with a primary ─────────────────────────────────────────

function PairForm({ onDone }: { onDone: () => void }) {
  const [url, setUrl] = React.useState("");
  const [code, setCode] = React.useState("");
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await api.post("/admin/sync/pair", { primary_url: url, code, name });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section icon={<ArrowUpFromLine className="h-4 w-4 text-text-tertiary" />} title="Back this server up to a primary">
      <p className="text-xs text-text-secondary">
        Use this on a travelling server. On the primary, open this same tab and create a pairing
        code, then enter it here. You only pair once: the pairing survives this server being
        switched off and on.
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="space-y-1.5 sm:col-span-3">
          <label className="text-xs font-medium text-text-tertiary">Primary&apos;s API address</label>
          <input className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://frame.example.com/api" />
        </div>
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-text-tertiary">Pairing code</label>
          <input className={inputClass} value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX" />
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <label className="text-xs font-medium text-text-tertiary">Name for this server</label>
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Satellite Vienna" />
        </div>
      </div>
      {error && <p className="text-xs text-status-error">{error}</p>}
      <Button size="sm" onClick={submit} disabled={busy || !url || !code || !name}>
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
        Pair
      </Button>
    </Section>
  );
}

// ─── Satellite: one project row ─────────────────────────────────────────────

function LinkState({ link }: { link: SyncLink | null }) {
  const formatBytes = useFormatBytes();
  if (!link) return <StatusPill tone="muted">Not backed up</StatusPill>;
  if (link.status === "pending") return <StatusPill tone="warning">Waiting for the primary to approve</StatusPill>;
  if (link.status === "rejected") return <StatusPill tone="error">Rejected on the primary</StatusPill>;
  const p = link.progress;
  if (!p) return <StatusPill tone="info">Approved, nothing to send yet</StatusPill>;
  if (p.safe_to_wipe)
    return (
      <StatusPill tone="success">
        <CheckCircle2 className="h-3 w-3" /> All {p.files.backed_up} files backed up and verified. Safe to wipe.
      </StatusPill>
    );
  const done = p.files.backed_up ?? 0;
  const total = Object.values(p.files).reduce((a, b) => a + b, 0);
  return (
    <StatusPill tone="info">
      {done} of {total} files backed up ({formatBytes(p.bytes_backed_up)} of {formatBytes(p.bytes_total)})
    </StatusPill>
  );
}

function ProjectRow({
  project,
  primaryProjects,
  onChange,
}: {
  project: { id: string; name: string; link: SyncLink | null };
  primaryProjects: { id: string; name: string }[] | undefined;
  onChange: () => void;
}) {
  const link = project.link;
  const [target, setTarget] = React.useState<string>(link?.requested_primary_project_id ?? "__new__");
  const [newName, setNewName] = React.useState<string>(link?.requested_new_name ?? project.name);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");

  const locked = link?.status === "approved";

  const propose = async () => {
    setBusy(true);
    setError("");
    try {
      await api.put("/admin/sync/links", {
        satellite_project_id: project.id,
        target_project_id: target === "__new__" ? null : target,
        new_name: target === "__new__" ? newName : null,
      });
      onChange();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!link) return;
    setBusy(true);
    try {
      await api.delete(`/admin/sync/links/${link.id}`);
      onChange();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md border border-border p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-text-primary">{project.name}</span>
        <LinkState link={link} />
      </div>
      {locked ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
          <span>
            Backs up into <span className="font-medium text-text-primary">{link?.primary_project_name}</span> on the primary
            {link?.decided_by_name ? `, approved by ${link.decided_by_name}` : ""}.
          </span>
          <Button size="sm" variant="ghost" onClick={remove} disabled={busy}>
            Stop backing up
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-text-tertiary">On the primary, put it in</label>
            <select className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="__new__">A new project…</option>
              {(primaryProjects ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            {target === "__new__" && (
              <>
                <label className="text-[11px] font-medium text-text-tertiary">New project&apos;s name</label>
                <input className={inputClass} value={newName} onChange={(e) => setNewName(e.target.value)} />
              </>
            )}
          </div>
          <Button size="sm" onClick={propose} disabled={busy || (target === "__new__" && !newName.trim())}>
            {link ? "Ask again" : "Ask the primary"}
          </Button>
        </div>
      )}
      {error && <p className="text-xs text-status-error">{error}</p>}
    </div>
  );
}

function SatelliteView({ status, refresh }: { status: NonNullable<SyncStatus["primary"]>; refresh: () => void }) {
  const formatBytes = useFormatBytes();
  const { data: primaryProjects, error: projectsError } = useSWR<{ id: string; name: string }[]>(
    "/admin/sync/primary/projects",
    (key: string) => api.get<{ id: string; name: string }[]>(key),
  );
  const [busy, setBusy] = React.useState(false);

  const runNow = async () => {
    setBusy(true);
    try {
      await api.post("/admin/sync/run");
    } finally {
      setBusy(false);
      setTimeout(refresh, 1500);
    }
  };

  const unpair = async () => {
    if (!window.confirm("Stop backing this server up? Files already copied stay on both servers.")) return;
    await api.delete(`/admin/sync/peers/${status.id}`);
    refresh();
  };

  const retry = async (id: string) => {
    await api.post(`/admin/sync/files/${id}/retry`);
    refresh();
  };

  const current = status.current_file;

  return (
    <>
      <Section icon={<ArrowUpFromLine className="h-4 w-4 text-text-tertiary" />} title={`Backing up to ${status.name}`}>
        <div className="grid grid-cols-1 gap-1 text-xs text-text-secondary sm:grid-cols-2">
          <span>Address: <span className="text-text-primary">{status.base_url}</span></span>
          <span>Primary&apos;s key: <span className="font-mono text-text-primary">{status.fingerprint}</span></span>
          <span>Last reached: <span className="text-text-primary">{when(status.last_contact_at)}</span></span>
        </div>
        {status.last_error && (
          <p className="rounded-md bg-status-warning/10 px-2 py-1.5 text-xs text-status-warning">
            Can&apos;t reach the primary right now: {status.last_error}. It retries every minute on its own.
          </p>
        )}
        {current && (
          <div className="space-y-1">
            <p className="text-xs text-text-secondary">
              Sending <span className="font-medium text-text-primary">{current.filename}</span>:{" "}
              {formatBytes(current.bytes_sent)} of {formatBytes(current.size_bytes ?? 0)}
            </p>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
              <div
                className="h-full bg-status-info"
                style={{ width: `${Math.min(100, (100 * current.bytes_sent) / Math.max(1, current.size_bytes ?? 1))}%` }}
              />
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={runNow} disabled={busy}>
            <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} /> Check now
          </Button>
          <Button size="sm" variant="ghost" onClick={unpair}>
            <Unlink className="h-3.5 w-3.5" /> Unpair
          </Button>
        </div>
      </Section>

      <Section icon={<Server className="h-4 w-4 text-text-tertiary" />} title="Projects">
        <p className="text-xs text-text-secondary">
          Choose where each project goes on the primary. The primary&apos;s admin approves each one
          once. Files are sent one at a time, and each is checked with SHA-256 on both servers
          before it counts as backed up. Nothing is ever deleted here.
        </p>
        {projectsError && (
          <p className="text-xs text-status-warning">
            Couldn&apos;t load the primary&apos;s projects ({errorText(projectsError)}). You can still pick &quot;A new project&quot;.
          </p>
        )}
        <div className="space-y-2">
          {status.projects.map((p) => (
            <ProjectRow key={p.id + (p.link?.status ?? "")} project={p} primaryProjects={primaryProjects} onChange={refresh} />
          ))}
        </div>
      </Section>

      {status.problems.length > 0 && (
        <Section icon={<RefreshCw className="h-4 w-4 text-text-tertiary" />} title="Files that need a look">
          <ul className="space-y-1.5">
            {status.problems.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-text-primary">{f.filename}</span>
                <span className="flex-1 text-text-secondary">{f.last_error}</span>
                {f.status === "failed" && (
                  <Button size="sm" variant="ghost" onClick={() => retry(f.id)}>
                    Retry
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

// ─── Primary: pairing codes, satellites, approvals ──────────────────────────

function PairingCodeCard() {
  const [code, setCode] = React.useState<{ code: string; expires_at: string; fingerprint: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const make = async () => {
    setBusy(true);
    try {
      setCode(await api.post<{ code: string; expires_at: string; fingerprint: string }>("/admin/sync/pairing-code"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section icon={<KeyRound className="h-4 w-4 text-text-tertiary" />} title="Add a satellite">
      <p className="text-xs text-text-secondary">
        A satellite is a travelling server that backs its files up to this one. Create a code
        and enter it on the satellite, in this same tab. Each code works once.
      </p>
      {code && (
        <div className="rounded-md border border-border p-3 space-y-1">
          <p className="font-mono text-lg tracking-widest text-text-primary">{code.code}</p>
          <p className="text-xs text-text-secondary">
            Valid until {new Date(code.expires_at).toLocaleTimeString()}. After pairing, check that the
            satellite shows this server&apos;s key as <span className="font-mono">{code.fingerprint}</span>.
          </p>
        </div>
      )}
      <Button size="sm" onClick={make} disabled={busy}>
        <KeyRound className="h-3.5 w-3.5" /> Create pairing code
      </Button>
    </Section>
  );
}

function IncomingLink({ link, onChange, projects }: { link: SyncLink; onChange: () => void; projects: { id: string; name: string }[] }) {
  const [target, setTarget] = React.useState<string>(link.requested_primary_project_id ?? "__new__");
  const [newName, setNewName] = React.useState(link.requested_new_name ?? link.satellite_project_name);
  const [error, setError] = React.useState("");
  const act = async (what: "approve" | "reject") => {
    setError("");
    try {
      await api.post(
        `/admin/sync/links/${link.id}/${what}`,
        what === "approve"
          ? { target_project_id: target === "__new__" ? null : target, new_name: target === "__new__" ? newName : null }
          : undefined,
      );
      onChange();
    } catch (err) {
      setError(errorText(err));
    }
  };
  if (link.status !== "pending") {
    return (
      <li className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-text-primary">{link.satellite_project_name}</span>
        {link.status === "approved" ? (
          <StatusPill tone="success">into {link.primary_project_name}</StatusPill>
        ) : (
          <StatusPill tone="error">rejected</StatusPill>
        )}
      </li>
    );
  }
  return (
    <li className="rounded-md border border-border p-2 space-y-2 text-xs">
      <div className="flex items-center justify-between">
        <span className="font-medium text-text-primary">{link.satellite_project_name}</span>
        <StatusPill tone="warning">wants to back up</StatusPill>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
        <select className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="__new__">A new project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        {target === "__new__" ? (
          <input className={inputClass} value={newName} onChange={(e) => setNewName(e.target.value)} />
        ) : (
          <span />
        )}
        <Button size="sm" onClick={() => act("approve")}>Approve</Button>
        <Button size="sm" variant="ghost" onClick={() => act("reject")}>Reject</Button>
      </div>
      {error && <p className="text-status-error">{error}</p>}
    </li>
  );
}

function SatellitesList({ satellites, refresh }: { satellites: SyncStatus["satellites"]; refresh: () => void }) {
  const { data: projects } = useSWR<{ id: string; name: string }[]>("/admin/sync/projects", (key: string) =>
    api.get<{ id: string; name: string }[]>(key),
  );
  if (satellites.length === 0) return null;
  const unpair = async (id: string, name: string) => {
    if (!window.confirm(`Unpair ${name}? Files it already sent stay here.`)) return;
    await api.delete(`/admin/sync/peers/${id}`);
    refresh();
  };
  return (
    <Section icon={<Server className="h-4 w-4 text-text-tertiary" />} title="Satellites">
      <div className="space-y-3">
        {satellites.map((s) => (
          <div key={s.id} className="rounded-md border border-border p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-text-primary">{s.name}</span>
              <Button size="sm" variant="ghost" onClick={() => unpair(s.id, s.name)}>
                <Unlink className="h-3.5 w-3.5" /> Unpair
              </Button>
            </div>
            <p className="text-xs text-text-secondary">
              Key <span className="font-mono">{s.fingerprint}</span> · last seen {when(s.last_contact_at)} ·{" "}
              {s.files.verified ?? 0} files received and verified
              {s.files.mismatch ? `, ${s.files.mismatch} being resent after a checksum mismatch` : ""}
            </p>
            <ul className="space-y-1.5">
              {s.links.map((l) => (
                <IncomingLink key={l.id + l.status} link={l} onChange={refresh} projects={projects ?? []} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Section>
  );
}

export function SyncTab() {
  const { data, error, mutate, isLoading } = useSWR<SyncStatus>("/admin/sync", (key: string) => api.get<SyncStatus>(key), {
    refreshInterval: 5000,
  });
  const refresh = () => void mutate();

  if (isLoading) return <Loader2 className="h-4 w-4 animate-spin text-text-tertiary" />;
  if (error || !data) return <p className="text-xs text-status-error">{errorText(error)}</p>;

  return (
    <div className="space-y-4">
      <p className="text-xs text-text-secondary">
        This server&apos;s key: <span className="font-mono text-text-primary">{data.fingerprint}</span>
      </p>
      {/* A server is either a satellite (it has a primary) or a primary (it
          has satellites). Until it is either, both ways in are offered. */}
      {data.primary ? (
        <SatelliteView status={data.primary} refresh={refresh} />
      ) : data.satellites.length > 0 ? (
        <>
          <PairingCodeCard />
          <SatellitesList satellites={data.satellites} refresh={refresh} />
        </>
      ) : (
        <>
          <p className="text-xs text-text-secondary">
            Is this your main server, or one that travels? On the main server, add a satellite.
            On a travelling server, pair it with the main one.
          </p>
          <PairingCodeCard />
          <PairForm onDone={refresh} />
        </>
      )}
    </div>
  );
}
