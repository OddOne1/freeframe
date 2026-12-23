'use client'

import * as React from 'react'
import {
  Lock,
  AlertTriangle,
  Clock,
  Loader2,
  CheckCircle2,
  XCircle,
  Download,
  ArrowLeft,
  Columns2,
  MessageSquare,
  User,
  FileText,
  Image as ImageIcon,
  Video,
  Music,
} from 'lucide-react'
import { cn, resolveApiMediaUrl } from '@/lib/utils'
import { viewportIsXlUp } from '@/hooks/use-media-query'
import { Button } from '@/components/ui/button'
import { GuestCommentInput } from '@/components/review/guest-comment-input'
import { FolderShareViewer } from '@/components/share/folder-share-viewer'
import { GuestCommentList } from '@/components/share/guest-comment-list'
import type { Asset, SharePermission, ProjectBranding, ShareLinkAppearance, DownloadVariant } from '@/types'
import { ShareFieldsPanel } from '@/components/share/share-fields-panel'
import { useShareSidebar, type FieldsVisibility, type ShareSidebar } from '@/components/share/use-share-sidebar'
import { DownloadMenu } from '@/components/share/download-menu'
import { SharePlayer } from '@/components/share/share-player'
import { setShareLinkVisibility, shareFetch } from '@/lib/share-fetch'
import dynamic from 'next/dynamic'
import { useShareStream, useShareVersions } from '@/hooks/use-share-versions'
import type { AssetVersion } from '@/types'

// Loaded only when a link actually has versions to switch between.
const ShareVersions = dynamic(
  () => import('@/components/share/share-versions').then((m) => m.ShareVersions),
  { ssr: false },
)

// ─── Types ────────────────────────────────────────────────────────────────────

interface ShareValidateResponse {
  asset?: Asset
  asset_id?: string | null
  folder_id?: string | null
  project_id?: string | null
  folder_name?: string
  project_name?: string
  title?: string
  description?: string | null
  permission?: SharePermission
  allowed_download_variants?: DownloadVariant[]
  fields_visibility?: FieldsVisibility
  show_versions?: boolean
  /** §188 — read access to comments, separate from `permission`. */
  show_comments?: boolean
  show_watermark?: boolean
  appearance?: ShareLinkAppearance | null
  visibility?: string
  requires_password?: boolean
  requires_auth?: boolean
  share_session?: string | null
  expired?: boolean
  /** §209 — when this link stops working, or null for one that never does.
   *  Used only to cap how long a guest's remembered name survives. */
  expires_at?: string | null
  created_by_name?: string | null
  viewer_name?: string | null
  viewer_email?: string | null
  branding?: ProjectBranding | null
  error?: string
}

// ─── Utility ──────────────────────────────────────────────────────────────────

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'

/**
 * The secure-link sign-in prompt's target: /login, told to come back here.
 *
 * Built from the route's token alone — never from `window.location` or
 * anything else a visitor can shape — and percent-encoded twice over: the
 * token as a path segment, then the whole path as the `from` value. The
 * login form still runs it through `safeNext` before following it.
 *
 * Not exported: a Next page module may only export what Next defines.
 */
function signInHrefFor(token: string): string {
  return `/login?from=${encodeURIComponent(`/share/${encodeURIComponent(token)}`)}`
}

async function fetchShareInfo(
  token: string,
  password?: string,
  logOpen?: boolean,
): Promise<ShareValidateResponse> {
  const params = new URLSearchParams()
  if (password) params.set('password', password)
  if (logOpen) params.set('log_open', 'true')
  const qs = params.toString() ? `?${params.toString()}` : ''
  const url = `${API_URL}/share/${token}${qs}`

  // Include auth token if user is already logged in (for secure links)
  const headers: Record<string, string> = {}
  let accessToken: string | null = null
  try {
    if (typeof window !== 'undefined') {
      accessToken = localStorage.getItem('ff_access_token')
    }
  } catch {}
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`
  }

  const response = await fetch(url, { headers })
  if (!response.ok) {
    if (response.status === 403) {
      const data = await response.json().catch(() => ({}))
      if (data.detail === 'Incorrect password') {
        return { requires_password: true, error: 'Incorrect password' }
      }
      return { requires_password: true }
    }
    if (response.status === 410) return { expired: true }
    return {}
  }
  return response.json()
}

// ─── Password gate ────────────────────────────────────────────────────────────

interface PasswordGateProps {
  onSubmit: (password: string) => void
  error?: string | null
  loading?: boolean
}

function PasswordGate({ onSubmit, error, loading }: PasswordGateProps) {
  const [password, setPassword] = React.useState('')

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (password.trim()) onSubmit(password.trim())
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg-primary p-4">
      <div className="w-full max-w-sm rounded-xl border border-border bg-bg-secondary p-6 shadow-xl">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-accent-muted">
            <Lock className="h-5 w-5 text-accent" />
          </div>
          <div>
            <h1 className="text-sm font-semibold text-text-primary">Password required</h1>
            <p className="text-xs text-text-tertiary">Enter the password to access this link</p>
          </div>
        </div>
        <form onSubmit={handleSubmit} className="space-y-3">
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password…"
            autoFocus
            className="flex h-9 w-full rounded-md border border-border bg-bg-tertiary px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-border-focus"
          />
          {error && <p className="text-xs text-status-error">{error}</p>}
          <Button type="submit" size="sm" className="w-full" loading={loading}>
            Access link
          </Button>
        </form>
      </div>
    </div>
  )
}

// ─── Error state ──────────────────────────────────────────────────────────────

interface ErrorStateProps {
  expired?: boolean
}

function ErrorState({ expired }: ErrorStateProps) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg-primary p-4">
      <div className="w-full max-w-sm rounded-xl border border-border bg-bg-secondary p-6 text-center shadow-xl">
        <div className="mb-4 flex justify-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-status-error/10">
            {expired ? (
              <Clock className="h-6 w-6 text-status-error" />
            ) : (
              <AlertTriangle className="h-6 w-6 text-status-error" />
            )}
          </div>
        </div>
        <h1 className="text-sm font-semibold text-text-primary">
          {expired ? 'Link expired' : 'Link not found'}
        </h1>
        <p className="mt-1 text-xs text-text-tertiary">
          {expired
            ? 'This share link has expired and is no longer accessible.'
            : 'This share link is invalid or has been removed.'}
        </p>
      </div>
    </div>
  )
}

// ─── Guest approval actions ───────────────────────────────────────────────────

interface GuestApprovalActionsProps {
  token: string
  asset: Asset
}

function GuestApprovalActions({ token, asset }: GuestApprovalActionsProps) {
  const [status, setStatus] = React.useState<'idle' | 'approved' | 'rejected'>('idle')
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function handleDecision(decision: 'approved' | 'rejected') {
    setLoading(true)
    setError(null)
    try {
      const response = await fetch(`${API_URL}/share/${token}/${decision === 'approved' ? 'approve' : 'reject'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_id: asset.id }),
      })
      if (!response.ok) throw new Error('Failed to submit decision')
      setStatus(decision)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit')
    } finally {
      setLoading(false)
    }
  }

  if (status === 'approved') {
    return (
      <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-green-500/10 border border-green-500/20">
        <CheckCircle2 className="h-4 w-4 text-green-400" />
        <span className="text-sm font-medium text-green-400">Approved</span>
      </div>
    )
  }

  if (status === 'rejected') {
    return (
      <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-red-500/10 border border-red-500/20">
        <XCircle className="h-4 w-4 text-red-400" />
        <span className="text-sm font-medium text-red-400">Rejected</span>
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2">
      {error && <span className="text-xs text-red-400 mr-2">{error}</span>}
      <Button
        variant="secondary"
        size="sm"
        onClick={() => handleDecision('rejected')}
        disabled={loading}
        className="text-red-400 border-red-500/30 hover:border-red-500/60 hover:bg-red-500/10"
      >
        <XCircle className="h-4 w-4" />
        Reject
      </Button>
      <Button
        variant="primary"
        size="sm"
        onClick={() => handleDecision('approved')}
        loading={loading}
        className="bg-green-600 hover:bg-green-700"
      >
        <CheckCircle2 className="h-4 w-4" />
        Approve
      </Button>
    </div>
  )
}

// ─── Share Top Bar ────────────────────────────────────────────────────────────

interface ShareTopBarProps {
  shareName: string
  assetName?: string
  downloadVariants: DownloadVariant[]
  token: string
  assetId: string
  sidebarOpen: boolean
  onToggleSidebar: () => void
  /** §33 — false when both panels are disabled; the button opens nothing. */
  showSidebarToggle: boolean
  onBack?: () => void
  branding: ProjectBranding | null
  shareSession?: string | null
  /** The version on screen, for the download. */
  versionId?: string | null
  /** The version switcher and compare button, when the link offers them. */
  versionControls?: React.ReactNode
}

function ShareTopBar({
  shareName,
  assetName,
  downloadVariants,
  token,
  assetId,
  sidebarOpen,
  onToggleSidebar,
  showSidebarToggle,
  onBack,
  branding,
  shareSession,
  versionId,
  versionControls,
}: ShareTopBarProps) {
  const primaryColor = branding?.primary_color ?? '#7c3aed'

  return (
    <div className="flex items-center justify-between border-b border-white/[0.06] px-3 h-12 bg-zinc-950 shrink-0">
      {/* Left: back + avatar + breadcrumb */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {onBack && (
          <button
            onClick={onBack}
            className="flex items-center justify-center h-7 w-7 rounded-md text-zinc-400 hover:text-white hover:bg-white/10 transition-colors shrink-0"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
        )}

        {/* Avatar placeholder */}
        <div
          className="flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-bold text-white shrink-0"
          style={{ backgroundColor: primaryColor }}
        >
          {branding?.logo_s3_key ? (
            <img
              src={`${API_URL}/share/branding/logo`}
              alt=""
              className="h-full w-full rounded-full object-cover"
              onError={(e) => {
                ;(e.target as HTMLImageElement).style.display = 'none'
              }}
            />
          ) : (
            'FF'
          )}
        </div>

        {/* Breadcrumb */}
        <nav className="flex items-center gap-1 text-[13px] min-w-0">
          <span className="text-zinc-500 shrink-0 truncate max-w-[200px]">
            {shareName}
          </span>
          {assetName && (
            <>
              <span className="text-zinc-600">/</span>
              <span className="text-white font-medium truncate">{assetName}</span>
            </>
          )}
        </nav>
      </div>

      {/* Right: download + panel toggle */}
      <div className="flex items-center gap-2 shrink-0">
        {versionControls}
        <DownloadMenu
          token={token}
          shareSession={shareSession}
          versionId={versionId}
          assetId={assetId}
          variants={downloadVariants}
          iconOnly={false}
          className="inline-flex items-center gap-1.5 rounded-md bg-purple-600 hover:bg-purple-700 px-3 py-1.5 text-xs font-medium text-white transition-colors disabled:opacity-60"
        />

        {showSidebarToggle && (
        <button
          onClick={onToggleSidebar}
          className={cn(
            'flex items-center justify-center h-8 w-8 rounded-md transition-colors',
            sidebarOpen
              ? 'bg-white/10 text-white'
              : 'text-zinc-500 hover:text-white hover:bg-white/10',
          )}
          title="Toggle panel"
        >
          <Columns2 className="h-4 w-4" />
        </button>
        )}
      </div>
    </div>
  )
}

// ─── Share Media Viewer ───────────────────────────────────────────────────────

interface ShareMediaViewerProps {
  asset: Asset & { thumbnail_url?: string; stream_url?: string }
  token: string
  streamUrl: string | null
  /** The transparency rendition, for a video with an alpha channel. */
  alphaStreamUrl?: string | null
  streamLoading: boolean
  shareSession?: string | null
  /** An older version is on screen: its own stream is shown, not the
   *  asset-level thumbnail, which is the latest version's. */
  olderVersionId?: string | null
  olderPosterUrl?: string | null
}

function ShareMediaViewer({ asset, token, streamUrl, alphaStreamUrl, streamLoading, shareSession, olderVersionId, olderPosterUrl }: ShareMediaViewerProps) {
  return (
    <div className="flex-1 flex items-center justify-center bg-black min-h-0 overflow-hidden">
      {asset.asset_type === 'video' && (
        // flex-col, not the centring box the bare <video> needed: the
        // player sizes itself (`flex flex-col h-full w-full`) and centres
        // its own frame, exactly as it does on the folder-share path.
        <div className="w-full h-full flex flex-col">
          {streamLoading ? (
            <div className="flex-1 flex items-center justify-center">
              <Loader2 className="h-8 w-8 animate-spin text-zinc-500" />
            </div>
          ) : streamUrl ? (
            <SharePlayer
              key={olderVersionId ?? 'latest'}
              assetId={asset.id}
              streamUrl={streamUrl}
              shareSession={shareSession}
              posterUrl={olderPosterUrl}
              alphaStreamUrl={alphaStreamUrl ?? null}
              token={token}
            />
          ) : (
            <div className="flex flex-col items-center gap-2">
              <Video className="h-10 w-10 text-zinc-700" />
              <p className="text-sm text-zinc-500">Video unavailable</p>
            </div>
          )}
        </div>
      )}

      {asset.asset_type === 'audio' && (
        <div className="w-full max-w-2xl px-8">
          {streamLoading ? (
            <Loader2 className="h-6 w-6 animate-spin text-zinc-500 mx-auto" />
          ) : streamUrl ? (
            <div className="space-y-6">
              <div className="flex flex-col items-center gap-3">
                <div className="h-24 w-24 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center">
                  <Music className="h-10 w-10 text-zinc-500" />
                </div>
                <p className="text-sm font-medium text-zinc-300">{asset.name}</p>
              </div>
              {/* Resolved HERE, not in state (§186): a bare <audio> tag has
                  nothing downstream to resolve for it — unlike the video
                  branch, which hands the RAW url to VideoPlayer. */}
              <audio src={resolveApiMediaUrl(streamUrl) ?? undefined} controls className="w-full">
                Your browser does not support audio playback.
              </audio>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <Music className="h-10 w-10 text-zinc-700" />
              <p className="text-sm text-zinc-500">Audio unavailable</p>
            </div>
          )}
        </div>
      )}

      {(asset.asset_type === 'image' || asset.asset_type === 'image_carousel') && (
        <div className="w-full h-full flex items-center justify-center p-4">
          <img
            key={olderVersionId ?? 'latest'}
            src={olderVersionId ? resolveApiMediaUrl(streamUrl) ?? undefined : resolveApiMediaUrl(asset.thumbnail_url) || resolveApiMediaUrl(asset.stream_url) || `${API_URL}/share/${token}/thumbnail/${asset.id}`}
            alt={asset.name}
            className="max-h-full max-w-full object-contain"
            onError={(e) => {
              const target = e.target as HTMLImageElement
              target.style.display = 'none'
              const parent = target.parentElement
              if (parent) {
                const fallback = document.createElement('div')
                fallback.className = 'flex flex-col items-center gap-2'
                fallback.innerHTML = `
                  <svg class="h-10 w-10 text-zinc-700" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
                  <p class="text-sm text-zinc-500">Image unavailable</p>
                `
                parent.appendChild(fallback)
              }
            }}
          />
        </div>
      )}
    </div>
  )
}

// ─── Share Right Panel ────────────────────────────────────────────────────────

interface ShareRightPanelProps {
  token: string
  /**
   * §234 D — the password session. Every share call this panel makes now
   * goes through the same gate the media already did: the comment listing,
   * the composer's POST, and the fields panel (which has required it since
   * §33 and was never given it here, so Fields was broken on every
   * password-protected asset link).
   */
  shareSession?: string | null
  asset: Asset & { thumbnail_url?: string; stream_url?: string }
  permission: SharePermission
  commentRefreshKey: number
  onCommentPosted: () => void
  /** The shared visibility decision (§33) — this panel does not re-derive it. */
  sidebar: ShareSidebar
  /** The version on screen: comments are listed and posted for it. */
  versionId?: string | null
}

function ShareRightPanel({
  token,
  shareSession,
  asset,
  permission,
  commentRefreshKey,
  onCommentPosted,
  sidebar,
  versionId,
}: ShareRightPanelProps) {
  const { showTabSwitcher, showComments, activeTab, setActiveTab } = sidebar

  return (
    /* §224 — ONE element: a drawer over the player below `xl`, the same
       in-flow 360px column at `xl`+. In flow at every width it squeezed the
       player on anything narrower than a laptop. Its toggle was already
       visible and already worked — only what it revealed was unusable. */
    <div
      data-testid="share-asset-panel"
      className="fixed inset-y-0 right-0 z-40 flex w-[360px] max-w-[90vw] flex-col overflow-hidden border-l border-white/[0.06] bg-[#141416] shadow-2xl animate-in slide-in-from-right-2 duration-150 xl:static xl:z-auto xl:w-[360px] xl:max-w-none xl:shrink-0 xl:shadow-none">
      {/* Tabs — §33: only when there is actually something to switch
          between. A switcher with one live tab and one dead one is worse
          than no switcher. */}
      {showTabSwitcher && (
      <div className="px-4 pt-3 pb-2 shrink-0">
        <div className="flex items-center bg-white/5 rounded-lg p-0.5">
          <button
            onClick={() => setActiveTab('comments')}
            className={cn(
              'flex-1 py-1.5 text-[13px] font-medium rounded-md transition-all flex items-center justify-center gap-1.5',
              activeTab === 'comments'
                ? 'bg-white/10 text-white shadow-sm'
                : 'text-zinc-500 hover:text-zinc-300',
            )}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Comments
          </button>
          <button
            onClick={() => setActiveTab('fields')}
            className={cn(
              'flex-1 py-1.5 text-[13px] font-medium rounded-md transition-all flex items-center justify-center gap-1.5',
              activeTab === 'fields'
                ? 'bg-white/10 text-white shadow-sm'
                : 'text-zinc-500 hover:text-zinc-300',
            )}
          >
            <FileText className="h-3.5 w-3.5" />
            Fields
          </button>
        </div>
      </div>
      )}

      {/* Content */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {activeTab === 'comments' && showComments ? (
          <>
            {/* Comments header */}
            <div className="px-4 py-2 shrink-0 flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">All comments</span>
            </div>

            {/* Comment list */}
            <GuestCommentList
              token={token}
              shareSession={shareSession}
              refreshKey={commentRefreshKey}
              versionId={versionId}
            />

            {/* Approval actions */}
            {permission === 'approve' && (
              <div className="px-4 py-3 border-t border-white/[0.06] shrink-0">
                <GuestApprovalActions token={token} asset={asset} />
              </div>
            )}

            {/* Comment input */}
            {/* §33 — no "comments are disabled" placeholder: the panel used
                to be absent entirely for a view-only link.
                §188 — it can now be PRESENT on one, because reading and
                posting became separate settings. So the input needs the
                gate the panel's own existence used to provide, or a
                read-only viewer gets a compose box whose every submit
                403s at POST /share/{token}/comment. Same condition the
                folder viewer's `canComment` uses. */}
            {(permission === 'comment' || permission === 'approve') && (
              <GuestCommentInput
                token={token}
                shareSession={shareSession}
                onCommentPosted={onCommentPosted}
                versionId={versionId}
                className="border-t border-white/[0.06] bg-[#141416]"
              />
            )}
          </>
        ) : (
          // §33 — the same panel the folder viewer uses, fed by the same
          // share-token route. The level (basic vs full) is decided
          // server-side, so this cannot show more than the link permits.
          <ShareFieldsPanel token={token} assetId={asset.id} shareSession={shareSession} />
        )}
      </div>
    </div>
  )
}


// ─── Share Viewer (single asset — Frame.io layout) ────────────────────────────

interface ShareViewerProps {
  token: string
  /** §234 D — threaded down to every share call the panel makes. */
  shareSession?: string | null
  asset: Asset & { thumbnail_url?: string; stream_url?: string }
  permission: SharePermission
  downloadVariants: DownloadVariant[]
  fieldsVisibility: FieldsVisibility
  /** §188 — read access to existing comments, separate from `permission`. */
  showComments?: boolean
  branding: ProjectBranding | null
  shareName?: string
  onBack?: () => void
}

function ShareViewer({
  token,
  shareSession,
  asset,
  permission,
  downloadVariants,
  fieldsVisibility,
  showComments,
  branding,
  shareName,
  onBack,
}: ShareViewerProps) {
  /**
   * RAW, exactly as the API returned it — `/stream/hls/...?token=...` (§186).
   *
   * It used to be resolved here, at the point of storage. That was fine
   * while the only consumers were bare `<audio>`/`<video>` tags, and became
   * a 404 the moment §184 routed the video through the real `VideoPlayer`:
   * that component resolves `initialStreamUrl` itself, by design and by its
   * own docstring ("this player is the ONE place a stream URL may be
   * resolved"), so the URL arrived already resolved and came out
   * `/api/api/stream/...`.
   *
   * The rule lib/utils.ts states: exactly one place may resolve, and in
   * production NEXT_PUBLIC_API_URL is itself "/api" so nothing downstream
   * can detect a second pass. Third occurrence — §32, §139, now this. So
   * the value travels raw and each consumer resolves at the point of use,
   * or hands it to something that does.
   */
  const [streamUrl, setStreamUrl] = React.useState<string | null>(asset.stream_url ?? null)
  const [alphaStreamUrl, setAlphaStreamUrl] = React.useState<string | null>(
    (asset as { alpha_stream_url?: string | null }).alpha_stream_url ?? null,
  )
  const [streamLoading, setStreamLoading] = React.useState(false)
  const [commentKey, setCommentKey] = React.useState(0)
  const [sidebarOpen, setSidebarOpen] = React.useState(true)
  // §224 — same rule as every other right panel: below `xl` it overlays
  // the content, so it starts closed.
  React.useEffect(() => {
    if (!viewportIsXlUp()) setSidebarOpen(false)
  }, [])
  // §33 — one decision, shared with the folder viewer.
  const sidebar = useShareSidebar({ permission, fieldsVisibility, showComments })

  // For video/audio assets, get a stream URL if not already provided
  React.useEffect(() => {
    if (asset.stream_url) {
      setStreamUrl(asset.stream_url)
      setAlphaStreamUrl((asset as { alpha_stream_url?: string | null }).alpha_stream_url ?? null)
      return
    }
    if (asset.asset_type !== 'video' && asset.asset_type !== 'audio') return
    setStreamLoading(true)
    shareFetch(token, `${API_URL}/share/${token}/stream/${asset.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.stream_url) setStreamUrl(data.stream_url)
        else if (data?.url) setStreamUrl(data.url)
        setAlphaStreamUrl(data?.alpha_url ?? null)
      })
      .catch(() => null)
      .finally(() => setStreamLoading(false))
  }, [token, asset.asset_type, asset.stream_url, asset.id])

  // Versions, newest first; empty unless the link offers a choice.
  const versions = useShareVersions(token, asset.id, shareSession)
  const [picked, setPicked] = React.useState<string | null>(null)
  const [compareOpen, setCompareOpen] = React.useState(false)
  const selected = versions.find((v) => v.id === picked) ?? versions[0] ?? null
  const olderVersionId = selected && selected.id !== versions[0]?.id ? selected.id : null
  const older = useShareStream(token, asset.id, olderVersionId, shareSession)
  const selectVersion = React.useCallback((v: AssetVersion) => setPicked(v.id), [])

  const displayName = shareName || branding?.custom_title || 'FreeFrame'

  return (
    <div className="absolute inset-0 flex flex-col bg-zinc-950 text-white overflow-hidden">
      {/* Top bar */}
      <ShareTopBar
        shareName={displayName}
        assetName={asset.name}
        downloadVariants={downloadVariants}
        token={token}
        assetId={asset.id}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((p) => !p)}
        showSidebarToggle={sidebar.showSidebar}
        onBack={onBack}
        branding={branding}
        shareSession={shareSession}
        versionId={selected?.id}
        versionControls={
          selected && (
            <ShareVersions
              standalone
              token={token}
              shareSession={shareSession}
              asset={asset}
              versions={versions}
              currentId={selected.id}
              onSelect={selectVersion}
              permission={permission}
              showComments={sidebar.showComments}
              onCompareOpenChange={setCompareOpen}
            />
          )
        }
      />

      {/* Main content: viewer + sidebar */}
      <div className="flex flex-1 overflow-hidden min-h-0">
        {/* Left: full-screen media viewer */}
        {compareOpen ? (
          <div className="flex-1" />
        ) : (
          <ShareMediaViewer
            asset={asset}
            token={token}
            shareSession={shareSession}
            olderVersionId={olderVersionId}
            olderPosterUrl={olderVersionId ? older.thumbnailUrl : null}
            streamUrl={olderVersionId ? older.url : streamUrl}
            alphaStreamUrl={olderVersionId ? older.alphaUrl : alphaStreamUrl}
            streamLoading={olderVersionId ? !older.url && !older.failed : streamLoading}
          />
        )}

        {/* §224 — the scrim, below `xl` only. */}
        {sidebar.showSidebar && sidebarOpen && (
          <div
            className="fixed inset-0 z-30 bg-black/50 xl:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}

        {/* Right: comments panel */}
        {sidebar.showSidebar && sidebarOpen && (
          <ShareRightPanel
            token={token}
            shareSession={shareSession}
            asset={asset}
            permission={permission}
            commentRefreshKey={commentKey}
            onCommentPosted={() => setCommentKey((k) => k + 1)}
            sidebar={sidebar}
            versionId={selected?.id}
          />
        )}
      </div>

      {/* Custom footer */}
      {branding?.custom_footer && (
        <div className="shrink-0 border-t border-white/[0.06] px-4 py-1.5 text-center">
          <p className="text-2xs text-zinc-600">{branding.custom_footer}</p>
        </div>
      )}
    </div>
  )
}

// ─── Folder Asset Viewer (single asset within folder share) ──────────────────

interface FolderAssetViewerProps {
  token: string
  assetId: string
  permission: SharePermission
  downloadVariants: DownloadVariant[]
  fieldsVisibility: FieldsVisibility
  branding: any
  folderName: string
  onBack: () => void
}

function FolderAssetViewer({
  token,
  assetId,
  permission,
  downloadVariants,
  fieldsVisibility,
  branding,
  folderName,
  onBack,
}: FolderAssetViewerProps) {
  const [streamUrl, setStreamUrl] = React.useState<string | null>(null)
  const [thumbnailUrl, setThumbnailUrl] = React.useState<string | null>(null)
  const [assetInfo, setAssetInfo] = React.useState<{
    name: string
    asset_type: string
    description?: string
    status?: string
    keywords?: string[]
  } | null>(null)
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)

    const streamPromise = shareFetch(token, `${API_URL}/share/${token}/stream/${assetId}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)

    const thumbPromise = shareFetch(token, `${API_URL}/share/${token}/thumbnail/${assetId}`)
      .then((r) => {
        if (!r.ok) return null
        const contentType = r.headers.get('content-type')
        if (contentType?.includes('application/json')) {
          return r.json()
        }
        return { url: `${API_URL}/share/${token}/thumbnail/${assetId}` }
      })
      .catch(() => null)

    Promise.all([streamPromise, thumbPromise]).then(([streamData, thumbData]) => {
      if (cancelled) return
      // RAW, like ShareViewer's own state (§186) — this value is handed
      // straight to <ShareViewer asset={pseudoAsset}> as `stream_url`, and
      // from there to VideoPlayer, which does the one resolve. Resolving
      // here made that two.
      //
      // NOTE: nothing renders this component today (no <FolderAssetViewer>
      // anywhere) — a folder share goes through FolderShareViewer instead.
      // Kept correct rather than left as a landmine for whoever revives it.
      if (streamData?.url) setStreamUrl(streamData.url)
      if (streamData?.name)
        setAssetInfo({
          name: streamData.name,
          asset_type: streamData.asset_type ?? 'image',
          description: streamData.description,
          status: streamData.status,
          keywords: streamData.keywords,
        })
      else setAssetInfo({ name: 'Asset', asset_type: 'image' })
      if (thumbData?.url) setThumbnailUrl(resolveApiMediaUrl(thumbData.url))
      setLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [token, assetId])

  if (loading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-zinc-950">
        <Loader2 className="h-8 w-8 animate-spin text-zinc-500" />
      </div>
    )
  }

  const assetType = assetInfo?.asset_type ?? 'image'

  // Build a pseudo-asset object for the viewer
  const pseudoAsset = {
    id: assetId,
    name: assetInfo?.name ?? 'Asset',
    asset_type: assetType,
    description: assetInfo?.description,
    status: assetInfo?.status ?? 'draft',
    keywords: assetInfo?.keywords ?? [],
    thumbnail_url: thumbnailUrl,
    stream_url: streamUrl,
  } as Asset & { thumbnail_url?: string; stream_url?: string }

  return (
    <ShareViewer
      token={token}
      asset={pseudoAsset}
      permission={permission}
      downloadVariants={downloadVariants}
      fieldsVisibility={fieldsVisibility}
      branding={branding}
      shareName={folderName}
      onBack={onBack}
    />
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function SharePage({
  params,
}: {
  params: { token: string }
}) {
  const { token } = params

  type PageState =
    | { stage: 'loading' }
    | { stage: 'password_required'; error?: string; loading?: boolean }
    | { stage: 'expired' }
    | { stage: 'invalid' }
    | { stage: 'auth_required'; title?: string }
    | {
        stage: 'ready'
        asset: Asset & { thumbnail_url?: string; stream_url?: string }
        permission: SharePermission
        downloadVariants: DownloadVariant[]
        fieldsVisibility: FieldsVisibility
        showVersions: boolean
        showComments: boolean
        branding: ProjectBranding | null
      }
    | {
        stage: 'folder_ready'
        folderName: string
        title: string
        description: string | null
        createdByName: string | null
        viewerName: string | null
        permission: SharePermission
        downloadVariants: DownloadVariant[]
        fieldsVisibility: FieldsVisibility
        showVersions: boolean
        showComments: boolean
        appearance: ShareLinkAppearance
        branding: any
        /** §209 — the link's own expiry, so the browser can cap how long it
         *  remembers a guest's name for this link at the sooner of 30 days
         *  and this date. */
        expiresAt: string | null
      }

  const [state, setState] = React.useState<PageState>({ stage: 'loading' })
  const [shareSession, setShareSession] = React.useState<string | null>(null)
  const openLogged = React.useRef(false)

  async function validate(password?: string) {
    if (password) {
      setState({ stage: 'password_required', loading: true })
    }
    try {
      const shouldLogOpen = !password && !openLogged.current
      if (shouldLogOpen) openLogged.current = true
      const data = await fetchShareInfo(token, password, shouldLogOpen)
      if (data.requires_auth) {
        setState({ stage: 'auth_required', title: data.title })
        return
      }
      if (data.requires_password) {
        setState({ stage: 'password_required', error: data.error || undefined })
        return
      }
      if (data.expired) {
        setState({ stage: 'expired' })
        return
      }
      if (!data.permission) {
        setState({ stage: 'invalid' })
        return
      }

      // Secure links send the viewer's session on every later share request
      // (lib/share-fetch). Recorded before any of those components render.
      setShareLinkVisibility(token, data.visibility)

      // Store share session from password-protected link validation
      if (data.share_session) {
        setShareSession(data.share_session)
      }

      // Folder share mode OR project root share mode
      if ((data.folder_id || data.project_id) && !data.asset_id) {
        const defaultAppearance: ShareLinkAppearance = {
          layout: 'grid',
          theme: 'dark',
          accent_color: null,
          open_in_viewer: true,
          sort_by: 'created_at',
          card_size: 'm',
          aspect_ratio: 'landscape',
          thumbnail_scale: 'fill',
          show_card_info: true,
        }
        const folderName = data.folder_name ?? data.project_name ?? 'Shared'
        setState({
          stage: 'folder_ready',
          folderName,
          title: data.title ?? folderName,
          description: data.description ?? null,
          createdByName: data.created_by_name ?? null,
          viewerName: data.viewer_name ?? null,
          expiresAt: data.expires_at ?? null,
          permission: data.permission,
          downloadVariants: data.allowed_download_variants ?? [],
          fieldsVisibility: data.fields_visibility ?? 'disabled',
          showVersions: data.show_versions ?? true,
          showComments: data.show_comments ?? true,
          appearance: { ...defaultAppearance, ...(data.appearance ?? {}) },
          branding: data.branding ?? null,
        })
        return
      }

      // Standard asset share mode
      if (!data.asset) {
        setState({ stage: 'invalid' })
        return
      }
      setState({
        stage: 'ready',
        asset: data.asset,
        permission: data.permission,
        downloadVariants: data.allowed_download_variants ?? [],
        fieldsVisibility: data.fields_visibility ?? 'disabled',
        showVersions: data.show_versions ?? true,
        showComments: data.show_comments ?? true,
        branding: data.branding ?? null,
      })
    } catch {
      setState({ stage: 'invalid' })
    }
  }

  React.useEffect(() => {
    validate()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  if (state.stage === 'loading') {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-zinc-950">
        <Loader2 className="h-8 w-8 animate-spin text-zinc-500" />
      </div>
    )
  }

  if (state.stage === 'password_required') {
    return (
      <PasswordGate
        onSubmit={(pw) => validate(pw)}
        error={state.error}
        loading={state.loading}
      />
    )
  }

  if (state.stage === 'expired') {
    return <ErrorState expired />
  }

  if (state.stage === 'invalid') {
    return <ErrorState />
  }

  if (state.stage === 'auth_required') {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-bg-primary p-4">
        <div className="w-full max-w-sm rounded-xl border border-border bg-bg-secondary p-6 shadow-xl text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-accent-muted">
            <Lock className="h-6 w-6 text-accent" />
          </div>
          <h1 className="text-lg font-semibold text-text-primary">
            {state.title || 'Secure Share Link'}
          </h1>
          <p className="mt-2 text-sm text-text-tertiary">
            This link is private. Please sign in to view the shared content.
          </p>
          <a
            href={signInHrefFor(token)}
            className="mt-4 inline-flex w-full items-center justify-center rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent/90 transition-colors"
          >
            Sign in to continue
          </a>
        </div>
      </div>
    )
  }

  if (state.stage === 'folder_ready') {
    return (
      <FolderShareViewer
        token={token}
        shareSession={shareSession}
        folderName={state.folderName}
        title={state.title}
        description={state.description}
        createdByName={state.createdByName}
        viewerName={state.viewerName}
        permission={state.permission}
        downloadVariants={state.downloadVariants}
        fieldsVisibility={state.fieldsVisibility}
        showVersions={state.showVersions}
        showComments={state.showComments}
        appearance={state.appearance}
        branding={state.branding}
        linkExpiresAt={state.expiresAt}
      />
    )
  }

  return (
    <ShareViewer
      token={token}
      shareSession={shareSession}
      asset={state.asset}
      permission={state.permission}
      downloadVariants={state.downloadVariants}
      fieldsVisibility={state.fieldsVisibility}
      showComments={state.showComments}
      branding={state.branding}
    />
  )
}
