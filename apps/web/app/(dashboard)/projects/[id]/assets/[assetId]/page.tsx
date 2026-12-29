'use client'

import { useState, useEffect, useMemo, useRef, useCallback, type CSSProperties, type ElementType, type ReactNode } from 'react'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import useSWR from 'swr'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { ReviewProvider, useReview } from '@/components/review/review-provider'
import { VideoPlayer } from '@/components/review/video-player'
import { CompareOverlay } from '@/components/review/compare/compare-overlay'
import { canCompare } from '@/lib/compare-time'
import { AudioPlayer } from '@/components/review/audio-player'
import { ImageViewer } from '@/components/review/image-viewer'
import { StatusDropdown } from '@/components/shared/status-dropdown'
import { StarRating } from '@/components/shared/star-rating'
import { Avatar } from '@/components/shared/avatar'
import { AnnotationCanvas } from '@/components/review/annotation-canvas'
import { AnnotationOverlay } from '@/components/review/annotation-overlay'
import { CommentPanel } from '@/components/review/comment-panel'
import { CommentInput } from '@/components/review/comment-input'
import { TranscriptPanel } from '@/components/review/transcript-panel'
import { LutSidebar, LutSidebarToggle, useLutSidebarOpen } from '@/components/review/lut-sidebar'
import { SidecarMetadata } from '@/components/review/sidecar-metadata'
import { CustomFieldInput } from '@/components/projects/asset-metadata'
// ApprovalBar removed for now
import { VersionSwitcher } from '@/components/review/version-switcher'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ShareDialog } from '@/components/review/share-dialog'
import { useReviewStore } from '@/stores/review-store'
import { useAuthStore } from '@/stores/auth-store'
import { useComments } from '@/hooks/use-comments'
import { useSSE } from '@/hooks/use-sse'
import { useLiveVersions } from '@/hooks/use-live-versions'
import { useDeletedVersions, shouldSelectRestored } from '@/hooks/use-deleted-versions'
import { useLut } from '@/hooks/use-lut'
import type { TranscriptResponse, TranscriptionToggleResponse, LutExportResponse } from '@/types'
import { TechnicalMetadataList, formatBitrate } from '@/components/review/technical-metadata-list'
import type { CommentWithReplies } from '@/hooks/use-comments'
import { api, ApiError } from '@/lib/api'
import { useUploadStore } from '@/stores/upload-store'
import { useBreadcrumbStore } from '@/stores/breadcrumb-store'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Info,
  Loader2,
  Columns2,
  Upload,
  Download,
  FileText,
  Tag,
  CircleDot,
  Star,
  GitBranch,
  Activity,
    MessageSquare,
  Clock,
  HardDrive,
  Timer,
  Gauge,
  File as FileIcon,
  User as UserIcon,
  Pencil,
  CalendarDays,
  X,
  GitCompareArrows,
  MoreHorizontal,
  Share2,
} from 'lucide-react'
import Link from 'next/link'
import { cn, formatRelativeTime, formatTime, resolveApiMediaUrl } from '@/lib/utils'
import {
  viewportIsXlUp,
  useIsPhone,
  useCompactLandscape,
  usePhoneChrome,
} from '@/hooks/use-media-query'
import { useKeyboardInset } from '@/hooks/use-keyboard-inset'
import { useFormatBytes } from '@/hooks/use-byte-units'
import { triggerBrowserDownload } from '@/lib/download'
import { usePageTitle } from '@/hooks/use-page-title'
import type {
  Project,
  AssetResponse,
  AssetVersion,
  ProjectMember,
  FolderTreeNode,
  AssetStatus,
  User,
  TechnicalMetadata,
  MetadataField,
  AssetMetadata,
} from '@/types'

interface VoteEntry {
  user_id: string
  name: string
  avatar_url: string | null
  stars: number
  created_at: string | null
}

function countAllComments(list: CommentWithReplies[]): number {
  return list.reduce((sum, c) => sum + 1 + countAllComments(c.replies ?? []), 0)
}

function FieldRow({
  icon: Icon,
  label,
  children,
}: {
  icon: ElementType
  label: string
  children: ReactNode
}) {
  return (
    <div className="viewer-field-row flex items-center justify-between gap-3 py-2 border-b border-border/60 last:border-0">
      <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
        <Icon className="h-3.5 w-3.5" />
        {label}
      </span>
      <span className="text-xs text-text-primary font-medium text-right min-w-0 truncate">
        {children}
      </span>
    </div>
  )
}

function VoteBreakdown({ voters }: { voters: VoteEntry[] }) {
  if (voters.length === 0) return null

  const row = (v: VoteEntry) => (
    <div key={v.user_id} className="flex items-center justify-between gap-2 px-2 py-1.5">
      <div className="flex items-center gap-2 min-w-0">
        <Avatar src={v.avatar_url} name={v.name} size="sm" />
        <span className="text-xs text-text-primary truncate">{v.name}</span>
      </div>
      <StarRating value={v.stars} readOnly size="sm" />
    </div>
  )

  if (voters.length <= 5) {
    return (
      <div className="mt-1.5 rounded-md border border-border/60 divide-y divide-border/60">
        {voters.map(row)}
      </div>
    )
  }

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button className="mt-1.5 w-full flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 hover-none:min-h-11 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors">
          <span>Show all {voters.length} ratings</span>
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="z-[100] w-64 max-h-72 overflow-y-auto rounded-lg border border-border bg-bg-elevated shadow-xl py-1 divide-y divide-border/60"
        >
          {voters.map(row)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

function AssigneePicker({
  users,
  value,
  onChange,
  disabled,
}: {
  users: User[]
  value: string | null
  onChange: (userId: string | null) => void
  disabled: boolean
}) {
  const current = value ? users.find((u) => u.id === value) : null

  if (disabled) {
    return (
      <span className="flex items-center gap-1.5 min-w-0">
        {current && <Avatar src={current.avatar_url} name={current.name} size="sm" className="h-5 w-5" />}
        <span className="text-xs text-text-primary font-medium truncate">{current?.name ?? '—'}</span>
      </span>
    )
  }

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="viewer-field-control flex items-center gap-1.5 min-w-0 rounded-md border border-border h-7 hover-none:h-11 px-2 text-2xs text-text-primary hover:bg-bg-hover transition-colors"
        >
          {current ? (
            <>
              <Avatar src={current.avatar_url} name={current.name} size="sm" className="h-4 w-4" />
              <span className="truncate max-w-[100px]">{current.name}</span>
            </>
          ) : (
            <span className="text-text-tertiary">Unassigned</span>
          )}
          <ChevronDown className="h-3 w-3 text-text-tertiary shrink-0" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="z-[100] w-56 max-h-72 overflow-y-auto rounded-lg border border-border bg-bg-elevated shadow-xl py-1"
        >
          <DropdownMenu.Item
            onSelect={() => onChange(null)}
            className="flex items-center gap-2 px-2.5 py-1.5 hover-none:min-h-11 text-xs text-text-secondary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
          >
            Unassigned
          </DropdownMenu.Item>
          {users.map((u) => (
            <DropdownMenu.Item
              key={u.id}
              onSelect={() => onChange(u.id)}
              className="flex items-center gap-2 px-2.5 py-1.5 hover-none:min-h-11 text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
            >
              <Avatar src={u.avatar_url} name={u.name} size="sm" className="h-5 w-5" />
              <span className="truncate">{u.name}</span>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

function formatCustomFieldValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : '—'
  return String(value)
}


// Inline rename control for the Fields tab header — same optimistic-update
// shape as handleStatusChange (parent owns the state/API call; this is
// presentational). Falls back to a plain label when the viewer can't edit.
function EditableAssetName({
  name,
  canEdit,
  onSave,
}: {
  name: string
  canEdit: boolean
  onSave: (newName: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(name)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setDraft(name)
  }, [name])

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  function commit() {
    setEditing(false)
    const trimmed = draft.trim()
    if (trimmed && trimmed !== name) {
      onSave(trimmed)
    } else {
      setDraft(name)
    }
  }

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') {
            setDraft(name)
            setEditing(false)
          }
        }}
        className="flex-1 min-w-0 bg-transparent border-b border-border text-sm font-medium text-text-primary focus:outline-none"
      />
    )
  }

  return (
    <button
      type="button"
      disabled={!canEdit}
      onClick={() => canEdit && setEditing(true)}
      className={cn(
        'group flex items-center gap-1.5 min-w-0 text-left hover-none:min-h-11',
        canEdit && 'cursor-text',
      )}
    >
      <span className="text-sm font-medium text-text-primary truncate">{name}</span>
      {canEdit && (
        <Pencil className="h-3 w-3 text-text-tertiary opacity-0 group-hover:opacity-100 shrink-0 hover-none:opacity-100" />
      )}
    </button>
  )
}

const acceptByType: Record<string, string> = {
  video: 'video/*',
  audio: 'audio/*',
  image: 'image/*',
  image_carousel: 'image/*',
}

function ReviewScreenInner({ projectId }: { projectId: string }) {
  const formatBytes = useFormatBytes()
  const router = useRouter()
  const searchParams = useSearchParams()
  const pathname = usePathname()


  // §107 — the compare overlay is driven entirely by URL params, so it
  // survives a refresh and a pasted link. closeCompare strips ALL of them,
  // `compareRight` included: leaving that behind would restore a compare
  // pair the next time the param was set, with no visible cause.
  const compareOpen = Boolean(searchParams.get('compare'))
  const closeCompare = () => {
    const p = new URLSearchParams(searchParams.toString())
    for (const k of ['compare', 'compareRight', 'mode', 'offA', 'offB']) p.delete(k)
    router.replace(`${pathname}?${p.toString()}`, { scroll: false })
  }
  const openCompare = () => {
    const readyVersions = versions
      .filter((v) => v.processing_status === 'ready')
      .sort((a, b) => a.version_number - b.version_number)
    const cur = currentVersion ?? readyVersions[readyVersions.length - 1]
    if (!cur) return
    const prev =
      [...readyVersions].reverse().find((v) => v.version_number < cur.version_number) ??
      readyVersions.find((v) => v.id !== cur.id)
    if (!prev) return
    const p = new URLSearchParams(searchParams.toString())
    p.set('compare', prev.id)
    // Both sides named up front (#299), so the pair this opened with is the
    // pair a reload restores.
    p.set('compareRight', cur.id)
    router.replace(`${pathname}?${p.toString()}`, { scroll: false })
  }
  const { asset, versions, isLoading, refetchComments, refetchVersions } = useReview()

  // §108 — mark this asset's latest version as seen, which is what clears the
  // unseen-version badge on the grid.
  //
  // HERE, when the review view actually opens, not on hover or thumbnail
  // load: the badge says "you have not looked at this", and scrolling past a
  // card in a grid is not looking at it. Keyed on the asset id so navigating
  // between assets marks each one, and fire-and-forget because failing to
  // record a view must never break the viewer.
  //
  // §242 — a named callback now, because there is a SECOND moment the same
  // thing is true: a version that arrived while the page was open and that
  // the user then selected. The endpoint records the asset's latest version
  // and only ever moves forwards, so calling it again is idempotent.
  const markAssetSeen = useCallback(() => {
    const id = asset?.id
    if (!id) return
    api.post(`/assets/${id}/seen`, {}).catch(() => {})
  }, [asset?.id])
  useEffect(() => {
    markAssetSeen()
  }, [markAssetSeen])
  const { currentVersion, setCurrentVersion, isDrawingMode, focusedCommentId, playheadTime, seekTo, setFocusedCommentId, setActiveAnnotation } = useReviewStore()
  const { user, isSuperAdmin } = useAuthStore()

  /**
   * §242 — the version list follows reality while this page is open, and
   * says so when a version arrives from someone else.
   *
   * The refetch triggers and the diff both live in the hook; what the page
   * owns is the three lines of SSE wiring below (the project channel is
   * already connected here, so this adds no second EventSource) and handing
   * `newVersionIds` to the switcher — which renders the same in the top bar
   * and in the phone Fields tab, so BOTH call sites below get it.
   */
  const liveVersions = useLiveVersions({
    assetId: asset?.id,
    versions,
    refetchVersions,
    currentUserId: user?.id ?? null,
    currentVersionNumber: currentVersion?.version_number ?? null,
    onNewVersionSeen: markAssetSeen,
  })
  const startVersionUpload = useUploadStore((s) => s.startVersionUpload)
  const versionFileInputRef = useRef<HTMLInputElement>(null)
  const setExtraCrumbs = useBreadcrumbStore((s) => s.setExtraCrumbs)
  const setLabel = useBreadcrumbStore((s) => s.setLabel)
  usePageTitle(asset?.name ?? null)
  const [annotationData, setAnnotationData] = useState<Record<string, unknown> | null>(null)
  const [activeTab, setActiveTab] = useState<'comments' | 'fields' | 'transcript'>('comments')
  const [sidebarOpen, setSidebarOpen] = useState(true)

  /**
   * §228 / §228c — the TWO JavaScript breakpoints on this page.
   *
   * `phoneChrome` is the compact, touch-first CHROME: the one-row top bar,
   * the slim transport, version/status/rating inside the Fields tab, the
   * LUT sheet instead of the LUT column. That is a different TREE, which
   * no media query can express — the comments panel moves from a `fixed`
   * overlay to a flex child, and controls move from one parent to another.
   *
   * `compactLandscape` is the LAYOUT: beside the player rather than under
   * it. A phone on its side wants the same chrome as a phone upright and
   * the opposite layout, so the two questions are asked separately.
   *
   * Order matters at 667x375 (an iPhone SE on its side), where BOTH
   * `useIsPhone()` and `useCompactLandscape()` are true: the layout branch
   * below tests `compactLandscape` FIRST, because stacking a player, a tab
   * row, a list and a composer into 375px of height is the problem, not
   * the answer.
   *
   * Everything that is merely about SIZE — which top-bar controls are
   * labelled, which collapse into the `⋯` menu, how tall a Fields row is —
   * is a container or media query in globals.css instead.
   *
   * Both start `false` (= the existing desktop tree) and resolve in a
   * layout effect before paint, so the server and the first client render
   * agree.
   */
  const compactLandscape = useCompactLandscape()
  const phoneChrome = usePhoneChrome()
  /** The §228 single-screen STACK: a phone held upright. A phone on its
   *  side is `compactLandscape` instead, and gets the two-column screen. */
  const portraitPhone = useIsPhone() && !compactLandscape

  // The band of the layout viewport that iOS Safari's keyboard covers;
  // 0 everywhere else. Only read on a phone, where the input is pinned.
  const keyboardInset = useKeyboardInset(phoneChrome)

  // One ShareDialog instance, opened either by its own inline trigger or by
  // the `⋯` menu — not two mounted copies of the share panel.
  const [shareOpen, setShareOpen] = useState(false)
  // §224 — below `xl` the comments pane is a drawer over the player rather
  // than a 360px column beside it, so it starts closed: on a phone that
  // column left the video about 30px wide. Once per mount, not on resize.
  useEffect(() => {
    if (!viewportIsXlUp()) setSidebarOpen(false)
  }, [])
  const deepLinkApplied = useRef(false)

  // ── Transcript ──
  // Only video and audio ever get transcribed (see transcode_tasks.py's
  // dispatch), so the tab and this fetch don't exist for images at all.
  const supportsTranscript = asset?.asset_type === 'video' || asset?.asset_type === 'audio'
  const transcriptKey =
    supportsTranscript && asset && currentVersion
      ? `/assets/${asset.id}/transcript?version_id=${currentVersion.id}`
      : null
  const { data: transcript, isLoading: transcriptLoading, mutate: mutateTranscript } =
    useSWR<TranscriptResponse>(
      transcriptKey,
      // Takes the resolved key as a parameter rather than re-referencing the
      // nullable `asset`/`currentVersion` from the closure -- the latter
      // fails next build's strict null check even though the key is guarded.
      (key: string) => api.get<TranscriptResponse>(key),
    )

  // Transcription finishes minutes after the asset became playable, so the
  // panel subscribes rather than polls: the event just invalidates the SWR
  // key above and the real transcript renders in place of "Transcribing…".
  useSSE(asset?.project_id, {
    // §242 A1 — a version's status changed. `transcode_complete` carries
    // `{asset_id, version_id}` and `transcode_failed` carries `{asset_id,
    // error}`; neither says what the new status IS, so the answer comes
    // from re-reading the list rather than from patching a row.
    onTranscodeComplete: (data) => liveVersions.onVersionEvent(data.asset_id),
    onTranscodeFailed: (data) => liveVersions.onVersionEvent(data.asset_id),
    // Progress carries only a percentage, which this dropdown never shows.
    // The hook ignores it unless it is evidence of a version the page has
    // not heard of at all — see `onVersionProgress`.
    onTranscodeProgress: (data) => liveVersions.onVersionProgress(data.asset_id),
    onTranscriptionComplete: (data) => {
      if (data.asset_id === asset?.id) mutateTranscript()
    },
    onTranscriptionFailed: (data) => {
      if (data.asset_id === asset?.id) mutateTranscript()
    },
    onTranscriptionProcessing: (data) => {
      if (data.asset_id === asset?.id) mutateTranscript()
    },
    // §127 — patch the cached payload rather than refetching. Progress
    // arrives once per whole percent, and a round trip each time would be
    // a hundred requests per transcription for a number the event already
    // carries.
    onTranscriptionProgress: (data) => {
      if (data.asset_id !== asset?.id) return
      mutateTranscript(
        (prev) =>
          prev
            ? { ...prev, transcription_progress: data.percent }
            : prev,
        { revalidate: false },
      )
    },
    onLutExportReady: async (data) => {
      if (data.asset_id !== asset?.id) return
      setExporting(false)
      try {
        const res = await api.get<{ url: string }>(
          `/assets/${data.asset_id}/lut-export/${data.export_id}?version_id=${data.version_id}`,
        )
        // Same hidden-iframe trigger the plain download already uses, so
        // the browser treats it as a download rather than a navigation.
        triggerBrowserDownload(res.url)
      } catch {
        setExportError('The graded file was rendered but could not be fetched')
      }
    },
    onLutExportFailed: (data) => {
      if (data.asset_id !== asset?.id) return
      setExporting(false)
      setExportError(data.error || 'Graded export failed')
    },
    enabled: Boolean(asset?.project_id),
  })

  // §127 — the per-file transcription toggle.
  const [transcriptionBusy, setTranscriptionBusy] = useState(false)
  const handleTranscriptionToggle = async (enabled: boolean) => {
    if (!asset || !currentVersion) return
    setTranscriptionBusy(true)
    // Optimistic, like every other toggle in this app (§31, §120): the
    // switch moves on the click, and the server's answer replaces it.
    mutateTranscript(
      (prev) => (prev ? { ...prev, transcription_enabled: enabled } : prev),
      { revalidate: false },
    )
    try {
      await api.patch<TranscriptionToggleResponse>(
        `/assets/${asset.id}/transcription?version_id=${currentVersion.id}`,
        { enabled },
      )
    } finally {
      setTranscriptionBusy(false)
      // Whatever happened -- started, cancelled, refused -- the server's
      // state is the one that counts.
      void mutateTranscript()
    }
  }

  // Both throw on failure: the panel shows the server's message beside the control.
  const handleNameVoice = async (voice: number, name: string | null) => {
    if (!asset || !currentVersion) return
    await api.put(
      `/assets/${asset.id}/transcript/voices/${voice}?version_id=${currentVersion.id}`,
      { name },
    )
    await mutateTranscript()
  }
  const handleRecogniseSpeakers = async () => {
    if (!asset || !currentVersion) return
    await api.post(
      `/assets/${asset.id}/transcript/recognise-speakers?version_id=${currentVersion.id}`,
    )
    await mutateTranscript()
  }

  const captionsUrl = resolveApiMediaUrl(transcript?.captions_url ?? null)

  // ── LUT preview + graded download ──
  const lut = useLut(asset?.project_id, asset?.applied_lut_id ?? null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [lutSidebarOpen, toggleLutSidebar] = useLutSidebarOpen()

  // §119 — the control in the media toolbar now toggles a sidebar rather
  // than opening a dropdown. The list itself lives in its own column beside
  // the frame (rendered further down), so it cannot overlap the nav and has
  // room for group headers and full LUT names.
  const lutSelectedName = lut.luts.find((l) => l.id === lut.selectedId)?.name ?? null

  // §228 — NOT on a phone. The toggle opens a 260px column beside the
  // frame, which on a 390px screen leaves the frame 130px wide. There the
  // same list is a sub-page of the player's settings sheet instead
  // (`lutSheetContent` below) — same component, same `useLut` state.
  const lutPicker = lut.supported && asset && !phoneChrome ? (
    <LutSidebarToggle
      open={lutSidebarOpen}
      onToggle={toggleLutSidebar}
      selectedName={lutSelectedName}
      isLoading={lut.isLoading || lut.isLoadingCube}
      className="shrink-0"
    />
  ) : null

  const lutSheetContent = lut.supported && asset && phoneChrome ? (
    <LutSidebar
      luts={lut.luts}
      selectedId={lut.selectedId}
      onSelect={(id) => lut.select(id)}
      // No `onClose`: the sheet's own back button is the way out of this
      // sub-page, so the panel's header is not rendered here.
      isLoading={lut.isLoading || lut.isLoadingCube}
      className="w-full border-r-0 bg-transparent animate-none"
    />
  ) : null

  async function handlePlainDownload() {
    if (!asset) return
    try {
      const data = await api.get<{ url: string }>(`/assets/${asset.id}/stream?download=true`)
      // §141 — one helper, which resolves the relative proxy path.
      triggerBrowserDownload(data?.url)
    } catch {}
  }

  async function handleGradedDownload() {
    if (!asset || !lut.selectedId || !currentVersion) return
    setExporting(true)
    setExportError(null)
    try {
      await api.post<LutExportResponse>(
        `/assets/${asset.id}/lut-export?version_id=${currentVersion.id}&lut_id=${lut.selectedId}`,
        {},
      )
      // Nothing else to do here -- the file is rendered server-side and
      // arrives via the lut_export_ready SSE event below.
    } catch (err: unknown) {
      const msg = err instanceof ApiError ? err.detail : 'Could not start the graded export'
      setExportError(msg)
      setExporting(false)
    }
  }

  // Navigating from a video to an image would otherwise leave the sidebar on
  // a Transcript tab whose button no longer exists.
  useEffect(() => {
    if (!supportsTranscript && activeTab === 'transcript') setActiveTab('comments')
  }, [supportsTranscript, activeTab])

  // Fetch folder tree to build the folder path for the breadcrumb
  const { data: folderTree } = useSWR<FolderTreeNode[]>(
    asset ? `/projects/${projectId}/folder-tree` : null,
    () => api.get<FolderTreeNode[]>(`/projects/${projectId}/folder-tree`),
  )

  // Set extra crumbs = [folder path..., asset name]
  // Don't register asset UUID as a label — use extraCrumbs for correct ordering
  useEffect(() => {
    if (!asset?.name) return

    function findPath(
      nodes: FolderTreeNode[],
      targetId: string,
      trail: { id: string; name: string }[],
    ): { id: string; name: string }[] | null {
      for (const node of nodes) {
        const next = [...trail, { id: node.id, name: node.name }]
        if (node.id === targetId) return next
        const found = findPath(node.children, targetId, next)
        if (found) return found
      }
      return null
    }

    const folderPath = asset.folder_id && folderTree
      ? (findPath(folderTree, asset.folder_id, []) ?? [])
      : []

    // §227 — written against THIS pathname. Unscoped, this folder path
    // plus the asset name was appended to the Header's crumbs on every
    // page the user visited afterwards, Settings included.
    setExtraCrumbs(pathname, [
      ...folderPath.map((f) => ({ label: f.name, href: `/projects/${projectId}?folder=${f.id}` })),
      { label: asset.name }, // asset name — no href (current page)
    ])
  }, [asset?.id, asset?.name, asset?.folder_id, folderTree, pathname, projectId, setExtraCrumbs])

  // The second layer (§227): drop them on the way out, guarded by pathname
  // so the unmount cannot wipe what the next page has already written.
  useEffect(
    () => () => useBreadcrumbStore.getState().clear(pathname),
    [pathname],
  )

  // Fetch project info for breadcrumb + register project name as label
  const { data: project } = useSWR<Project>(
    `/projects/${projectId}`,
    () => api.get<Project>(`/projects/${projectId}`),
  )
  useEffect(() => {
    if (project?.name) setLabel(pathname, projectId, project.name)
  }, [project?.name, projectId, pathname, setLabel])

  // Role-based permissions
  const { data: members } = useSWR<ProjectMember[]>(
    `/projects/${projectId}/members`,
    () => api.get<ProjectMember[]>(`/projects/${projectId}/members`),
  )
  // Project member user records, for the assignee picker in the Fields tab
  const memberIds = useMemo(() => (members ?? []).map((m) => m.user_id), [members])
  const { data: memberUsers } = useSWR<User[]>(
    memberIds.length > 0 ? `/users?ids=${memberIds.join(',')}` : null,
    (key: string) => api.get<User[]>(key),
  )

  const currentMember = members?.find((m) => m.user_id === user?.id)
  const currentRole = currentMember?.role ?? 'viewer'
  const canComment = currentRole !== 'viewer'
  const canVote = currentRole !== 'viewer'
  // Same omission as the five flags on the project page: `update_asset`
  // gates on ProjectRole.editor, which owner, admin and editor all clear.
  const canEditStatus =
    currentRole === 'owner' || currentRole === 'admin' || currentRole === 'editor'
  const canArchive = isSuperAdmin
  // Who can manually restart a stuck/failed version — the person who
  // uploaded it, the project owner, or a superadmin. Not opened up to
  // editors in general since it dispatches a real transcode job.
  const canRetryProcessing = Boolean(
    currentVersion && (isSuperAdmin || currentRole === 'owner' || currentVersion.created_by === user?.id),
  )

  // §238 — the "Delete this version" the Upload-didn't-finish panel
  // offers. Its own confirm state, because the one in `VersionSwitcher`
  // belongs to that menu; the delete itself is the SAME call
  // (`handleDeleteVersion`), so the two cannot diverge about what
  // deleting a version does.
  const [confirmIncompleteDelete, setConfirmIncompleteDelete] = useState(false)
  const [incompleteDeleteError, setIncompleteDeleteError] = useState<string | null>(null)
  useEffect(() => {
    setConfirmIncompleteDelete(false)
    setIncompleteDeleteError(null)
  }, [currentVersion?.id])

  const [statusOverride, setStatusOverride] = useState<AssetStatus | null>(null)
  useEffect(() => {
    setStatusOverride(null)
  }, [asset?.id])
  const displayStatus = statusOverride ?? asset?.status

  async function handleStatusChange(newStatus: AssetStatus) {
    if (!asset) return
    const previous = displayStatus
    setStatusOverride(newStatus)
    try {
      await api.patch(`/assets/${asset.id}`, { status: newStatus })
    } catch {
      setStatusOverride(previous ?? null)
    }
  }

  // Asset name override — same optimistic-update shape as statusOverride
  // above. Gated by canEditStatus: renaming is an asset-mutation action,
  // same permission bar already used for status changes in this file.
  const [nameOverride, setNameOverride] = useState<string | null>(null)
  useEffect(() => {
    setNameOverride(null)
  }, [asset?.id])
  const displayName = nameOverride ?? asset?.name

  async function handleRenameAsset(newName: string) {
    if (!asset) return
    const previous = displayName
    setNameOverride(newName)
    try {
      await api.patch(`/assets/${asset.id}`, { name: newName })
    } catch {
      setNameOverride(previous ?? null)
    }
  }

  // Expand/collapse for the full technical_metadata list in the Fields tab
  const [showAllFields, setShowAllFields] = useState(false)
  useEffect(() => {
    setShowAllFields(false)
  }, [asset?.id])

  // Rating state — overrides the value embedded in `asset` once the user rates it
  const [ratingState, setRatingState] = useState<{ avg_rating: number | null; rating_count: number; my_rating: number | null } | null>(null)
  useEffect(() => {
    setRatingState(null)
  }, [asset?.id])
  const avgRating = ratingState?.avg_rating ?? asset?.avg_rating ?? null
  const ratingCount = ratingState?.rating_count ?? asset?.rating_count ?? 0
  const myRating = ratingState?.my_rating ?? asset?.my_rating ?? null

  async function handleRate(stars: number) {
    if (!asset) return
    try {
      const result = await api.post<{ avg_rating: number | null; rating_count: number; my_rating: number | null }>(
        `/assets/${asset.id}/vote`,
        { stars },
      )
      setRatingState(result)
    } catch {
      // no-op — leave state as-is on failure
    }
  }

  // Due date / assignee / keywords — same optimistic-override shape as
  // statusOverride/nameOverride above. `undefined` means "no override yet,
  // defer to `asset`"; unlike statusOverride these fields can legitimately
  // be null (unassigned/no due date), so `??` alone can't distinguish an
  // explicit-null override from "no override" — hence the undefined sentinel.
  const [dueDateOverride, setDueDateOverride] = useState<string | null | undefined>(undefined)
  const [assigneeOverride, setAssigneeOverride] = useState<string | null | undefined>(undefined)
  const [keywordsOverride, setKeywordsOverride] = useState<string[] | undefined>(undefined)
  useEffect(() => {
    setDueDateOverride(undefined)
    setAssigneeOverride(undefined)
    setKeywordsOverride(undefined)
  }, [asset?.id])
  const displayDueDate = dueDateOverride !== undefined ? dueDateOverride : (asset?.due_date ?? null)
  const displayAssigneeId = assigneeOverride !== undefined ? assigneeOverride : (asset?.assignee_id ?? null)
  const displayKeywords = keywordsOverride !== undefined ? keywordsOverride : (asset?.keywords ?? [])
  const [keywordInput, setKeywordInput] = useState('')

  async function handleDueDateChange(newDate: string) {
    if (!asset) return
    const previous = displayDueDate
    const value = newDate || null
    setDueDateOverride(value)
    try {
      await api.patch(`/assets/${asset.id}/assignment`, { due_date: value })
    } catch {
      setDueDateOverride(previous)
    }
  }

  async function handleAssigneeChange(newAssigneeId: string | null) {
    if (!asset) return
    const previous = displayAssigneeId
    setAssigneeOverride(newAssigneeId)
    try {
      await api.patch(`/assets/${asset.id}/assignment`, { assignee_id: newAssigneeId })
    } catch {
      setAssigneeOverride(previous)
    }
  }

  async function saveKeywords(newKeywords: string[]) {
    if (!asset) return
    const previous = displayKeywords
    setKeywordsOverride(newKeywords)
    try {
      await api.patch(`/assets/${asset.id}`, { keywords: newKeywords })
    } catch {
      setKeywordsOverride(previous)
    }
  }

  function handleAddKeyword() {
    const kw = keywordInput.trim()
    if (kw && !displayKeywords.includes(kw)) {
      saveKeywords([...displayKeywords, kw])
      setKeywordInput('')
    }
  }

  function handleRemoveKeyword(kw: string) {
    saveKeywords(displayKeywords.filter((k) => k !== kw))
  }

  // Project-defined custom metadata fields (Settings-managed schema) + this
  // asset's current values for them. Saved individually via PUT
  // /assets/{id}/metadata, debounced per-field so free-text/number inputs
  // don't fire a request per keystroke.
  const { data: metadataFields } = useSWR<MetadataField[]>(
    `/projects/${projectId}/metadata-fields`,
    () => api.get<MetadataField[]>(`/projects/${projectId}/metadata-fields`),
  )
  const { data: assetMetadata } = useSWR<AssetMetadata[]>(
    asset ? `/assets/${asset.id}/metadata` : null,
    (key: string) => api.get<AssetMetadata[]>(key),
  )
  const [customValues, setCustomValues] = useState<Record<string, unknown>>({})
  useEffect(() => {
    if (assetMetadata) {
      const map: Record<string, unknown> = {}
      for (const m of assetMetadata) map[m.field_id] = m.value
      setCustomValues(map)
    }
  }, [assetMetadata])

  const customFieldTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  useEffect(() => {
    const timers = customFieldTimers.current
    return () => {
      Object.values(timers).forEach(clearTimeout)
    }
  }, [asset?.id])

  function handleCustomFieldChange(fieldId: string, value: unknown) {
    setCustomValues((prev) => ({ ...prev, [fieldId]: value }))
    if (customFieldTimers.current[fieldId]) clearTimeout(customFieldTimers.current[fieldId])
    customFieldTimers.current[fieldId] = setTimeout(() => {
      if (!asset) return
      api.put(`/assets/${asset.id}/metadata`, [{ field_id: fieldId, value }]).catch(() => {})
    }, 600)
  }

  // Manual restart for a version stuck in 'processing' or that ended
  // 'failed' — see the backend endpoint for the elapsed-time guard against
  // double-dispatching a still-running transcode.
  const [retryingVersion, setRetryingVersion] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)

  async function handleRetryProcessing() {
    if (!asset || !currentVersion) return
    setRetryingVersion(true)
    setRetryError(null)
    try {
      await api.post(`/assets/${asset.id}/versions/${currentVersion.id}/retry-processing`, {})
      await refetchVersions()
    } catch (err) {
      setRetryError(err instanceof ApiError ? err.detail : 'Failed to restart processing')
    } finally {
      setRetryingVersion(false)
    }
  }

  /**
   * §239 — may this user delete THIS version?
   *
   * The same rule as `canRetryProcessing` above and as the server's
   * `can_manage_version`: the uploader of that version, the project
   * owner, or a superadmin. Per version rather than per page, because
   * `created_by` differs row by row and an editor must not be offered a
   * delete on a colleague's upload.
   *
   * It is an optimistic gate on the MENU only. The server re-decides it,
   * and a refusal is shown rather than swallowed.
   */
  /**
   * §238 — may this user delete the version they are LOOKING AT?
   *
   * `canDeleteVersion` below is the same rule; this is it applied to the
   * current version, for the panel's own button. Optimistic, like the
   * menu's: the server re-decides, and a refusal is shown rather than
   * swallowed.
   */
  const canDeleteCurrentVersion = Boolean(
    currentVersion &&
      (isSuperAdmin || currentRole === 'owner' || currentVersion.created_by === user?.id),
  )

  const canDeleteVersion = useCallback(
    (version: AssetVersion) =>
      Boolean(isSuperAdmin || currentRole === 'owner' || version.created_by === user?.id),
    [isSuperAdmin, currentRole, user?.id],
  )

  /**
   * §241 item 1 — the REMOVED versions, on their own SWR key.
   *
   * The hook owns the only key that asks the server for deleted rows —
   * asked for there and nowhere else, which `deleted-versions.test.tsx`
   * pins by scanning the source. The provider's version read, the player,
   * §242's live list and the share pages keep seeing live versions only. A viewer still gets the red rows
   * (the route is open to anyone who may see the asset); what they do not
   * get is a Restore, because the server sets `can_restore` false for them.
   */
  const { removedVersions, mutateRemovedVersions } = useDeletedVersions(
    asset?.id,
    Boolean(asset?.id),
  )

  /**
   * Delete one version, then leave the page on a version that exists.
   *
   * The order matters. `setCurrentVersion` runs BEFORE the refetch: the
   * player, the comment panel, the transcript and the approval bar all
   * build their requests out of `currentVersion`, so leaving the deleted
   * one selected for the length of a round trip is a window in which
   * every one of them asks the server for a version that is now gone
   * (§121/§122 are the same lesson from the asset-switching side).
   *
   * The next version is the highest-numbered REMAINING one, preferring a
   * `ready` one — the same choice the provider makes on first load, so a
   * delete and a reload land on the same version.
   */
  async function handleDeleteVersion(version: AssetVersion) {
    if (!asset) return
    await api.delete(`/assets/${asset.id}/versions/${version.id}`)
    if (currentVersion?.id === version.id) {
      const remaining = [...versions]
        .filter((v) => v.id !== version.id)
        .sort((a, b) => b.version_number - a.version_number)
      setCurrentVersion(remaining.find((v) => v.processing_status === 'ready') ?? remaining[0] ?? null)
    }
    await refetchVersions()
    // The comments of the deleted version are hidden with it server-side,
    // so the panel has to be re-read rather than filtered here.
    await refetchComments()
    // §241 — a version just became a REMOVED row in the dropdown, which
    // is a different list from the provider's.
    await mutateRemovedVersions()
  }

  /**
   * §241 item 2 — put one removed version back.
   *
   * No confirm dialog: it is reversible and cheap. The toast (success and
   * the server's own failure message, including 409 `storage_limit`) is
   * the `VersionSwitcher`'s, so every surface that renders the menu
   * reports a restore the same way.
   *
   * Where it leaves the user: NOT on the restored version, unless that
   * version is now the highest live one and ready — the same "highest
   * ready" rule the provider applies on first load and `handleDeleteVersion`
   * applies on the way out. Restoring an old v2 while someone is reviewing
   * v7 must not move them.
   *
   * The live list is read once HERE rather than taken from `versions`: the
   * closure's copy is the list from before the restore, and the restored
   * row's `files` have to come from a response that no longer calls it
   * deleted (the server empties `files` for a deleted row, so the player
   * would be handed a version with no media).
   */
  async function handleRestoreVersion(version: AssetVersion) {
    if (!asset) return
    await api.post(`/assets/${asset.id}/versions/${version.id}/restore`)
    let live: AssetVersion[] = []
    try {
      live = (await api.get<AssetVersion[]>(`/assets/${asset.id}/versions`)) ?? []
    } catch {
      // The restore itself succeeded; the lists below refresh anyway.
    }
    const restored = live.find((v) => v.id === version.id)
    if (restored && shouldSelectRestored(restored, live)) setCurrentVersion(restored)
    await refetchVersions()
    await mutateRemovedVersions()
    // Its comments and approvals come back with it, hidden server-side
    // while it was deleted.
    await refetchComments()
  }

  // Fetch all assets for navigation (1 of N)
  const { data: allAssets } = useSWR<AssetResponse[]>(
    `/projects/${projectId}/assets`,
    () => api.get<AssetResponse[]>(`/projects/${projectId}/assets`),
  )

  const {
    comments,
    createComment,
    resolveComment,
    deleteComment,
    addReaction,
    removeReaction,
  } = useComments(asset?.id || '', currentVersion?.id || '')

  // Voter breakdown (who voted, how many stars each) — Fields tab
  const { data: voters } = useSWR<VoteEntry[]>(
    asset && ratingCount > 0 ? `/assets/${asset.id}/votes` : null,
    (key: string) => api.get<VoteEntry[]>(key),
  )

  // Uploader name for the Fields tab (asset.created_by is just a user id --
  // null once that user's been hard-deleted, in which case created_by_name,
  // a frozen snapshot from creation time, is the only name left to show).
  const { data: uploaderUsers } = useSWR<User[]>(
    asset?.created_by && !asset.created_by_name ? `/users?ids=${asset.created_by}` : null,
    (key: string) => api.get<User[]>(key),
  )
  const uploaderName = asset?.created_by_name ?? uploaderUsers?.[0]?.name ?? null

  const commentCount = countAllComments(comments)
  const primaryFile = currentVersion?.files?.[0]
  const totalFileSize = (currentVersion?.files ?? []).reduce((sum, f) => sum + (f.file_size_bytes || 0), 0)

  // Condensed resolution/codec/bitrate line under the header name — only
  // populates once ffprobe metadata exists (older assets predate the column).
  const tm = primaryFile?.technical_metadata
  const summaryParts = [
    primaryFile?.width != null && primaryFile?.height != null ? `${primaryFile.width}×${primaryFile.height}` : null,
    tm?.video_codec ?? tm?.audio_codec ?? null,
    formatBitrate(tm?.video_bit_rate ?? tm?.audio_bit_rate),
  ].filter(Boolean) as string[]

  // Deep-link to a specific comment from notification (?commentId=...)
  // Runs once after comments are loaded — seeks to timecode, focuses comment, shows annotation
  useEffect(() => {
    const commentId = searchParams.get('commentId')
    if (!commentId || deepLinkApplied.current || comments.length === 0) return
    const target = comments.find((c: any) => c.id === commentId)
    if (!target) return
    deepLinkApplied.current = true
    setFocusedCommentId(commentId)
    setActiveTab('comments')
    if ((target as any).timecode_start !== null && (target as any).timecode_start !== undefined) {
      seekTo((target as any).timecode_start, true)
    }
    if ((target as any).annotation?.drawing_data) {
      setActiveAnnotation((target as any).annotation.drawing_data)
    }
  }, [comments, searchParams, seekTo, setFocusedCommentId, setActiveAnnotation])

  // ?t=seconds opens paused at that moment (a SocialSnippet search result).
  const startAt = searchParams.get('t')
  const startedRef = useRef<string | null>(null)
  useEffect(() => {
    const seconds = Number(startAt)
    if (startAt === null || !Number.isFinite(seconds) || seconds < 0) return
    // Once per visit, and only when this asset's version is the one shown.
    if (!asset || currentVersion?.asset_id !== asset.id || startedRef.current === asset.id) return
    startedRef.current = asset.id
    seekTo(seconds, true)
  }, [startAt, asset, currentVersion, seekTo])

  // Asset navigation
  const currentIndex = allAssets?.findIndex((a) => a.id === asset?.id) ?? -1
  const totalAssets = allAssets?.length ?? 0
  const prevAsset = currentIndex > 0 ? allAssets?.[currentIndex - 1] : null
  const nextAsset = currentIndex < totalAssets - 1 ? allAssets?.[currentIndex + 1] : null

  const navigateAsset = (assetId: string) => {
    router.push(`/projects/${projectId}/assets/${assetId}`)
  }

  // Keyboard navigation for prev/next asset
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.key === 'ArrowLeft' && prevAsset) {
        e.preventDefault()
        navigateAsset(prevAsset.id)
      }
      if (e.key === 'ArrowRight' && nextAsset) {
        e.preventDefault()
        navigateAsset(nextAsset.id)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [prevAsset, nextAsset])

  if (isLoading || !asset) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          <span className="text-xs text-text-tertiary">Loading asset...</span>
        </div>
      </div>
    )
  }

  const handleSubmitComment = async (
    body: string,
    timecodeStart?: number,
    timecodeEnd?: number,
    annotation?: Record<string, unknown>,
    parentId?: string,
    visibility?: string,
    mentionUserIds?: string[],
  ) => {
    await createComment(
      body,
      timecodeStart,
      timecodeEnd,
      annotation || annotationData || undefined,
      parentId,
      visibility,
      mentionUserIds,
    )
    setAnnotationData(null)
    refetchComments()
  }

  const handleSubmitReply = async (parentId: string, body: string) => {
    await createComment(body, undefined, undefined, undefined, parentId)
    refetchComments()
  }

  const versionReady = currentVersion?.processing_status === 'ready'
  // §238 — THE SERVER'S verdict, not a guess from the other columns: this
  // version's upload never finished, so there is nothing to process and
  // nothing to restart. See `AssetVersion.failure_stage`.
  const versionUploadIncomplete = currentVersion?.failure_stage === 'upload'
  const versionProcessing =
    currentVersion?.processing_status === 'processing' ||
    currentVersion?.processing_status === 'uploading'
  // Past this, a legitimately-running transcode is very unlikely to still
  // be mid-flight — matches STUCK_PROCESSING_THRESHOLD_SECONDS server-side.
  const versionStuckProcessing =
    currentVersion?.processing_status === 'processing' &&
    Date.now() - new Date(currentVersion.created_at).getTime() > 30 * 60 * 1000

  const renderMediaViewer = () => {
    if (!currentVersion || !versionReady) {
      return (
        <div className="flex-1 flex items-center justify-center">
          <div className="flex flex-col items-center gap-4 text-center px-6">
            {versionProcessing ? (
              <>
                <div className="h-12 w-12 rounded-full bg-accent/10 flex items-center justify-center">
                  <Loader2 className="h-6 w-6 animate-spin text-accent" />
                </div>
                <div>
                  <p className="text-sm font-medium text-text-primary">Processing asset</p>
                  <p className="text-xs text-text-tertiary mt-1">
                    This may take a few minutes depending on file size.
                  </p>
                </div>
                {versionStuckProcessing && canRetryProcessing && (
                  <div className="flex flex-col items-center gap-2">
                    <p className="text-xs text-text-tertiary">
                      Taking much longer than usual? The worker may have died mid-task.
                    </p>
                    <button
                      onClick={handleRetryProcessing}
                      disabled={retryingVersion}
                      className="text-xs font-medium text-accent hover:underline disabled:opacity-50"
                    >
                      {retryingVersion ? 'Restarting…' : 'Restart processing'}
                    </button>
                    {retryError && <p className="text-xs text-status-error">{retryError}</p>}
                  </div>
                )}
              </>
            ) : versionUploadIncomplete ? (
              /* §238 — an upload that was interrupted, not a processing
                 failure. No red, no "Restart processing" (the server
                 refuses it with `upload_incomplete`, and rightly: there
                 is no object to process). The way forward is to remove
                 the empty version — which frees its number — and upload
                 again. */
              <>
                <div className="h-12 w-12 rounded-full bg-status-warning/10 flex items-center justify-center">
                  <Info className="h-6 w-6 text-status-warning" />
                </div>
                <div>
                  <p className="text-sm font-medium text-text-primary">
                    Upload didn&apos;t finish
                  </p>
                  <p className="text-xs text-text-tertiary mt-1">
                    This version was never fully uploaded, so there is
                    nothing to process. Delete it and upload again.
                  </p>
                </div>
                {canDeleteCurrentVersion && (
                  <div className="flex flex-col items-center gap-2">
                    {/* §239's rule, said here rather than discovered by
                        pressing a button that can only 409: an asset's
                        last version cannot be deleted on its own. */}
                    {versions.length > 1 ? (
                      <button
                        onClick={() => {
                          setIncompleteDeleteError(null)
                          setConfirmIncompleteDelete(true)
                        }}
                        className="text-xs font-medium text-accent hover:underline"
                      >
                        Delete this version
                      </button>
                    ) : (
                      <p className="text-xs text-text-tertiary max-w-[260px]">
                        This is the only version, so it cannot be deleted on
                        its own. Delete the file instead.
                      </p>
                    )}
                  </div>
                )}
              </>
            ) : currentVersion?.processing_status === 'failed' ? (
              <>
                <div className="h-12 w-12 rounded-full bg-status-error/10 flex items-center justify-center">
                  <Info className="h-6 w-6 text-status-error" />
                </div>
                <div>
                  <p className="text-sm font-medium text-text-primary">Processing failed</p>
                  <p className="text-xs text-text-tertiary mt-1">
                    Try uploading a new version of this asset{canRetryProcessing ? ', or restart processing on this one' : ''}.
                  </p>
                </div>
                {canRetryProcessing && (
                  <div className="flex flex-col items-center gap-2">
                    <button
                      onClick={handleRetryProcessing}
                      disabled={retryingVersion}
                      className="text-xs font-medium text-accent hover:underline disabled:opacity-50"
                    >
                      {retryingVersion ? 'Restarting…' : 'Restart processing'}
                    </button>
                    {retryError && <p className="text-xs text-status-error">{retryError}</p>}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="h-12 w-12 rounded-full bg-bg-tertiary flex items-center justify-center">
                  <Info className="h-6 w-6 text-text-tertiary" />
                </div>
                <div>
                  <p className="text-sm font-medium text-text-primary">Version not ready</p>
                  <p className="text-xs text-text-tertiary mt-1">
                    This version is still being prepared.
                  </p>
                </div>
              </>
            )}
          </div>
        </div>
      )
    }

    switch (asset.asset_type) {
      case 'video':
        return (
          <VideoPlayer
            assetId={asset.id}
            comments={comments}
            className="flex-1 min-h-0"
            captionsUrl={captionsUrl}
            captionsLanguage={transcript?.language ?? null}
            cube={lut.cube}
            lutPicker={lutPicker}
            compactControls={phoneChrome}
            lutSheetContent={lutSheetContent}
            lutLabel={lutSelectedName}
            overlay={
              <>
                <AnnotationOverlay key={focusedCommentId ?? 'none'} />
                {isDrawingMode && (
                  <AnnotationCanvas
                    onSave={(data) => setAnnotationData(data)}
                  />
                )}
              </>
            }
          />
        )
      case 'audio':
        return (
          <AudioPlayer
            asset={asset}
            version={currentVersion}
            comments={comments}
            className="flex-1"
            compactControls={phoneChrome}
          />
        )
      case 'image':
      case 'image_carousel':
        return (
          <div className="relative flex-1 flex items-center justify-center p-2 md:p-4 overflow-hidden">
            <ImageViewer
              asset={asset}
              version={currentVersion as any}
              cube={lut.cube}
              lutPicker={lutPicker}
              annotationCanvas={
                <>
                  <AnnotationOverlay key={focusedCommentId ?? 'none'} />
                  {isDrawingMode && (
                    <AnnotationCanvas
                      onSave={(data) => setAnnotationData(data)}
                    />
                  )}
                </>
              }
            />
          </div>
        )
      default:
        return null
    }
  }


  /**
   * ─── The Comments / Fields / Transcript panel, in three pieces ────────
   *
   * §228 — lifted out of the drawer so the phone layout and the drawer
   * render the SAME nodes rather than two copies of a 300-line panel that
   * can drift. On a phone they are stacked into the lower half of one
   * screen; at `md`+ they go back inside the drawer in exactly the order
   * and nesting they were in before, which is what keeps that layout
   * pixel-identical.
   */

  /**
   * One tab. Two shapes, chosen by `phoneChrome`:
   *
   *  - at `md`+, exactly the markup §228 had — a `flex-1 py-1.5` button
   *    that paints its own pill. Not touched, so the drawer is unchanged.
   *  - on a phone (§228b item 3b), a 36px-tall button holding a 28px-tall
   *    pill. The owner asked for "about half" of the row's 45px and
   *    "28-32px of visual height"; 28 is what the PILL is, and 36 is what
   *    the BUTTON is, because 36 is the hit-area floor item 3g sets and
   *    anything smaller would have to steal those pixels from the
   *    transport row above or the comment toolbar below.
   */
  const tabButton = (id: 'comments' | 'fields' | 'transcript', label: string) => {
    const active = activeTab === id
    if (phoneChrome) {
      return (
        <button
          key={id}
          data-testid={`viewer-tab-${id}`}
          data-active={active ? 'true' : 'false'}
          onClick={() => setActiveTab(id)}
          className="flex h-9 flex-1 items-center justify-center"
        >
          <span
            className={cn(
              // §228d item 2 — `rounded` (4px), not `rounded-md` (6px):
              // the strip's 8px radius minus the 4px inset it now has.
              'flex h-7 w-full items-center justify-center rounded text-[13px] font-medium transition-all',
              active
                ? 'bg-bg-hover text-text-primary shadow-sm'
                : 'text-text-tertiary',
            )}
          >
            {label}
          </span>
        </button>
      )
    }
    return (
      <button
        key={id}
        data-testid={`viewer-tab-${id}`}
        data-active={active ? 'true' : 'false'}
        onClick={() => setActiveTab(id)}
        className={cn(
          'flex-1 py-1.5 text-[13px] font-medium rounded-md transition-all',
          active
            ? 'bg-bg-hover text-text-primary shadow-sm'
            : 'text-text-tertiary hover:text-text-secondary',
        )}
      >
        {label}
      </button>
    )
  }

  /** The pill switch.
   *
   *  §228b item 3b — on a phone the three tabs now take the FULL width and
   *  the status chip is gone from this row. The chip was the advisor's way
   *  of keeping the file's state readable from the Comments tab; the owner
   *  decided against paying a row for it, and status is one tap away in
   *  the Fields tab, where §228 put every other piece of file state. What
   *  that buys: the row stops being a 44px band with a `flex-wrap` that
   *  could become two bands at 320px, and becomes one 36px row that cannot
   *  wrap at all. */
  const panelTabs = (
    <div
      data-testid="viewer-panel-tabs"
      className={cn(
        'shrink-0',
        phoneChrome
          // §228c item 1 — `mt-1 mb-0.5`. The owner: "the Comment section
          // as a whole is now overlaying the buttons above slightly. A few
          // pixels down are needed." Measured at 390x844 before that
          // change, the five rects in this column touched EXACTLY: the
          // transport row ended at y=344.4 and this row started at y=344.4,
          // so the pill strip's own background sat against the transport
          // row's bottom border with nothing between them, and the comment
          // toolbar sat against this row's border in turn.
          //
          // §228d item 1 — `py-1.5` INSIDE the border, replacing that
          // `mt-1`. "The comments bar divider is still overlapping."
          // §228c measured the gaps between SIBLING RECTS and got 4px
          // above and 2px below; what it never measured is the 1px line
          // this very element paints on its own bottom edge. With no
          // bottom padding the strip's rounded background ended on the
          // pixel the divider starts (measured: strip bottom 381.4,
          // divider top 381.4 at 390x844), so the strip sat ON the line —
          // which is what he saw, and why a sibling-gap assertion passed
          // while the screen looked wrong.
          //
          // The fix belongs on THIS element, not on a margin somewhere
          // else, because this element owns the line: padding separates
          // the strip from its own border, 6px above and 6px below, which
          // is what item 1 asks for. `mb-0.5` stays: that is the 2px
          // between the LINE and the comment toolbar, a different gap.
          // Total cost 8px (4 -> 12 of vertical space), the most this item
          // allows, out of the comment list — the player is `shrink-0` and
          // keeps its aspect ratio — so the list goes 317.6 -> 309.6 at
          // 390x844.
          ? 'flex items-center border-b border-border px-2 py-1.5 mb-0.5'
          : 'px-4 pt-3 pb-2',
      )}
    >
      <div
        data-testid="viewer-tab-strip"
        className={cn(
          'flex items-center bg-bg-tertiary rounded-lg',
          // §228c item 2 — `px-0.5`, for "if the buttons are selected left
          // or right, the selection goes outside the overall button area".
          // With no padding the first and last pill's edges were flush
          // with the strip's (measured: both at x=8 and x=382 against a
          // strip of 8→382), so at the four corners a 6px arc sat inside
          // an 8px arc and the pill's square shoulders painted over the
          // strip's rounding.
          //
          // §228d item 2 — `px-1`, i.e. 2px -> 4px. The owner, looking at
          // the deployed §228c: "the selection highlight is also still too
          // close to the edge on both sides." 2px is measurable and still
          // reads as flush at 3x, so the number goes up rather than being
          // defended.
          //
          // HORIZONTAL padding only, and that is the whole point: the pill
          // is ALREADY inset 4px top and bottom, because it is a 28px pill
          // centred in the 36px button that carries the hit area. Adding
          // `p-1` instead would either push the strip to 44px (8px of
          // growth, twice what this item allows) or cut the button to 28px
          // and take the tap target below the 36px floor §228b set. `px-1`
          // gets the 4px on all four sides for 0px of growth and no change
          // to the hit area — the strip stays 36px tall.
          //
          // The pill's radius drops with it: 8px container radius minus a
          // 4px inset is 4px (`rounded`), which is what keeps the two
          // curves concentric. At 6px it would have been tighter than the
          // corner it sits in.
          phoneChrome ? 'w-full min-w-0 px-1' : 'p-0.5',
        )}
      >
        {tabButton('comments', 'Comments')}
        {tabButton('fields', 'Fields')}
        {supportsTranscript && tabButton('transcript', 'Transcript')}
      </div>
    </div>
  )

  /** The active tab's body, WITHOUT the comment composer: on a phone that
   *  is pinned to the bottom of the screen rather than scrolling with the
   *  list, so it cannot be part of this. */
  const panelBody =
    activeTab === 'comments' ? (
      <CommentPanel
        comments={comments as any}
        currentUserId={user?.id}
        onResolve={resolveComment}
        onDelete={deleteComment}
        onAddReaction={addReaction}
        onRemoveReaction={removeReaction}
        onReply={() => {}}
        onSubmitReply={handleSubmitReply}
      />
    ) : activeTab === 'transcript' ? (
        <TranscriptPanel
          transcript={transcript}
          isLoading={transcriptLoading}
          currentTime={playheadTime}
          onSeek={(seconds) => seekTo(seconds, false)}
          onToggle={canEditStatus ? handleTranscriptionToggle : undefined}
          toggleBusy={transcriptionBusy}
          onNameVoice={canEditStatus ? handleNameVoice : undefined}
          onRecogniseSpeakers={canEditStatus ? handleRecogniseSpeakers : undefined}
        />
      ) : (
        <div data-testid="viewer-fields" className="viewer-fields flex-1 overflow-y-auto p-4">
          <div>
            <div data-testid="viewer-fields-name" className="viewer-fields-name pb-3 mb-1 border-b border-border/60">
              <div className="flex items-center gap-2">
                <FileText className="h-3.5 w-3.5 text-text-tertiary shrink-0" />
                <EditableAssetName
                  name={displayName ?? ''}
                  canEdit={canEditStatus}
                  onSave={handleRenameAsset}
                />
              </div>
              {summaryParts.length > 0 && (
                <p className="mt-1 pl-5 text-2xs text-text-tertiary">{summaryParts.join(' · ')}</p>
              )}
            </div>

            {/* ─── Phones: version, status and rating, at the top ──────────
                §228 A3 — "the buttons up top for version, draft, voting
                etc. should move to the comments/fields tab in mobile
                view", and "users can still vote and change the state of a
                file on the go" through this tab.

                The SAME components with the SAME handlers and the SAME
                gating the top bar used (`canEditStatus`, `canVote`,
                `canArchive`) — no copies and no second piece of state. The
                equivalent rows further down are rendered only when this
                block is not, so each control exists exactly once. */}
            {phoneChrome && (
              <div data-testid="viewer-fields-phone-controls">
                {versions.length > 0 && (
                  <div
                    data-testid="viewer-fields-version"
                    className="viewer-field-row flex items-center justify-between gap-3 py-2 border-b border-border/60"
                  >
                    <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
                      <GitBranch className="h-3.5 w-3.5" />
                      Version
                    </span>
                    <VersionSwitcher
                      versions={versions}
                      className="viewer-field-version"
                      canDeleteVersion={canDeleteVersion}
                      onDeleteVersion={handleDeleteVersion}
                      newVersionIds={liveVersions.newVersionIds}
                      removedVersions={removedVersions}
                      onRestoreVersion={handleRestoreVersion}
                    />
                  </div>
                )}
                {displayStatus && (
                  <div
                    data-testid="viewer-fields-status"
                    className="viewer-field-row flex items-center justify-between gap-3 py-2 border-b border-border/60"
                  >
                    <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
                      <CircleDot className="h-3.5 w-3.5" />
                      Status
                    </span>
                    <StatusDropdown
                      status={displayStatus}
                      onChange={canEditStatus ? handleStatusChange : undefined}
                      readOnly={!canEditStatus}
                      canArchive={canArchive}
                      className="viewer-field-control h-8 px-2"
                    />
                  </div>
                )}
                {(canVote || ratingCount > 0) && (
                  <div
                    data-testid="viewer-fields-rating"
                    className="viewer-field-row py-2 border-b border-border/60"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
                        <Star className="h-3.5 w-3.5" />
                        Rating
                      </span>
                      <div className="flex items-center gap-1.5">
                        <StarRating
                          value={myRating}
                          onChange={canVote ? handleRate : undefined}
                          readOnly={!canVote}
                          size="md"
                          // §228c item 3 — the hook the phone rule in
                          // globals.css shrinks these five targets with.
                          className="viewer-stars"
                        />
                        {ratingCount > 0 && (
                          <span className="text-xs text-text-secondary tabular-nums">{avgRating?.toFixed(1)}</span>
                        )}
                      </div>
                    </div>
                    {ratingCount > 0 && <VoteBreakdown voters={voters ?? []} />}
                  </div>
                )}
              </div>
            )}
            <FieldRow icon={Tag} label="Type">
              <span className="capitalize">{asset.asset_type.replace('_', ' ')}</span>
            </FieldRow>

            {/* Status — same control as the toolbar, compact.
                §228 — not rendered on a phone; the block above is. */}
            {!phoneChrome && (
            <div className="flex items-center justify-between gap-3 py-2 border-b border-border/60">
              <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
              <CircleDot className="h-3.5 w-3.5" />
                Status
            </span>
              {displayStatus && (
                <StatusDropdown
                  status={displayStatus}
                  onChange={canEditStatus ? handleStatusChange : undefined}
                  readOnly={!canEditStatus}
                  canArchive={canArchive}
                  className={canEditStatus ? 'h-7 px-2 text-2xs bg-transparent border-border' : 'h-6 px-2'}
                />
            )}
            </div>
            )}

            {/* Rating + per-voter breakdown — hidden entirely for users
              with no access at all (e.g. viewers); reviewers still
              see their own vote (canVote) but never the aggregate,
              which stays gated behind ratingCount from the backend.
              §228 — not on a phone; the block at the top of this tab is. */}
            {!phoneChrome && (canVote || ratingCount > 0) && (
              <div className="py-2 border-b border-border/60">
                <div className="flex items-center justify-between gap-3">
                  <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
                  <Star className="h-3.5 w-3.5" />
                    Rating
                </span>
                  <div className="flex items-center gap-1.5">
                    <StarRating
                      value={myRating}
                      onChange={canVote ? handleRate : undefined}
                    readOnly={!canVote}
                    size="sm"
                  />
                    {ratingCount > 0 && (
                      <span className="text-xs text-text-secondary tabular-nums">{avgRating?.toFixed(1)}</span>
                  )}
                </div>
                </div>
              {ratingCount > 0 && <VoteBreakdown voters={voters ?? []} />}
            </div>
            )}

            {/* Assignee */}
            <div data-testid="viewer-fields-assignee" className="viewer-field-row flex items-center justify-between gap-3 py-2 border-b border-border/60">
              <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
                <UserIcon className="h-3.5 w-3.5" />
                Assignee
              </span>
              <AssigneePicker
                users={memberUsers ?? []}
                value={displayAssigneeId}
                onChange={handleAssigneeChange}
                disabled={!canEditStatus}
              />
            </div>

            {/* Due date */}
            <div data-testid="viewer-fields-due" className="viewer-field-row flex items-center justify-between gap-3 py-2 border-b border-border/60">
              <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0">
                <CalendarDays className="h-3.5 w-3.5" />
                Due Date
              </span>
              {canEditStatus ? (
                <input
                  type="date"
                  value={displayDueDate ? displayDueDate.slice(0, 10) : ''}
                  onChange={(e) => handleDueDateChange(e.target.value)}
                  className="viewer-field-control h-7 hover-none:h-11 rounded-md border border-border bg-transparent px-2 text-2xs text-text-primary focus:outline-none focus:border-border-focus focus:ring-1 focus:ring-border-focus transition-colors"
                />
              ) : (
                <span className="text-xs text-text-primary font-medium">
                  {displayDueDate ? new Date(displayDueDate).toLocaleDateString() : '—'}
                </span>
              )}
            </div>

            {/* Keywords */}
            <div data-testid="viewer-fields-keywords" className="viewer-field-row py-2 border-b border-border/60">
              <span className="flex items-center gap-2 text-xs text-text-tertiary shrink-0 mb-1.5">
                <Tag className="h-3.5 w-3.5" />
                Keywords
              </span>
              <div className="flex flex-wrap gap-1.5 mb-1.5">
                {displayKeywords.length === 0 && (
                  <span className="text-xs text-text-primary">—</span>
                )}
                {displayKeywords.map((kw) => (
                  <span
                    key={kw}
                    className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary border border-border px-2 py-0.5 text-2xs text-text-secondary"
                  >
                    {kw}
                    {canEditStatus && (
                      <button
                        type="button"
                        onClick={() => handleRemoveKeyword(kw)}
                        // §227b's hit-area utility: a 44px target around a
                        // 12px ✕ without growing the chip it sits in.
                        className="tap-target-44 relative text-text-tertiary hover:text-text-primary transition-colors"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {canEditStatus && (
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={keywordInput}
                    onChange={(e) => setKeywordInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleAddKeyword()
                      }
                    }}
                    placeholder="Add keyword..."
                    className="viewer-field-control flex h-7 hover-none:h-11 flex-1 min-w-0 rounded-md border border-border bg-transparent px-2 text-2xs text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-border-focus focus:ring-1 focus:ring-border-focus transition-colors"
                  />
                  <button
                    type="button"
                    onClick={handleAddKeyword}
                    className="viewer-field-control h-7 hover-none:h-11 px-2 hover-none:px-4 rounded-md border border-border text-2xs text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors shrink-0"
                  >
                    Add
                  </button>
                </div>
              )}
            </div>

            {/* §228 — the real VersionSwitcher is at the top of this tab
                on a phone, so this read-only duplicate is not rendered
                there: two version controls in one list read as a bug. */}
            {!phoneChrome && currentVersion && (
              <FieldRow icon={GitBranch} label="Version">v{currentVersion.version_number}</FieldRow>
            )}
            {currentVersion && (
              <FieldRow icon={Activity} label="Processing">
                <span className={cn(
                  'capitalize',
                  currentVersion.processing_status === 'ready' && 'text-status-success',
                  currentVersion.processing_status === 'processing' && 'text-status-warning',
                  currentVersion.processing_status === 'failed' && 'text-status-error',
                currentVersion.processing_status === 'uploading' && 'text-text-tertiary',
              )}>
                  {currentVersion.processing_status === 'ready' ? 'DONE' : currentVersion.processing_status}
              </span>
              </FieldRow>
            )}
            <FieldRow icon={MessageSquare} label="Comments">{commentCount}</FieldRow>
            <FieldRow icon={Clock} label="Uploaded">{formatRelativeTime(asset.created_at)}</FieldRow>
            <FieldRow icon={UserIcon} label="Uploaded by">{uploaderName ?? '—'}</FieldRow>
            {totalFileSize > 0 && (
              <FieldRow icon={HardDrive} label="File size">{formatBytes(totalFileSize)}</FieldRow>
            )}
            {primaryFile?.duration_seconds != null && (
              <FieldRow icon={Timer} label="Duration">{formatTime(primaryFile.duration_seconds)}</FieldRow>
            )}
            {primaryFile?.fps != null && (
              <FieldRow icon={Gauge} label="Frame rate">{primaryFile.fps} fps</FieldRow>
            )}
            {primaryFile?.original_filename && (
              <FieldRow icon={FileIcon} label="Source filename">{primaryFile.original_filename}</FieldRow>
            )}

            {primaryFile?.technical_metadata &&
              Object.values(primaryFile.technical_metadata).some((v) => v !== undefined && v !== null) && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setShowAllFields((v) => !v)}
                    className="viewer-field-control w-full flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 hover-none:min-h-11 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
                  >
                    <span>{showAllFields ? 'Hide' : 'Show'} all fields</span>
                    <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', showAllFields && 'rotate-180')} />
                  </button>
                  {showAllFields && <TechnicalMetadataList metadata={primaryFile.technical_metadata} />}
                </div>
              )}

            {/* Sidecar-derived metadata. Kept visually separate from
                the block above: that is derived from the file itself,
                this is user-supplied. */}
            {/* canEdit was `canEditStatus || currentRole === 'admin'`
                — a local patch for the omission now fixed at the
                source, which TS flags as dead once canEditStatus
                covers admin itself. */}
            {asset && (
              <SidecarMetadata
                assetId={asset.id}
                canEdit={canEditStatus}
              />
            )}

            {/* Custom project-defined fields */}
            {metadataFields && metadataFields.length > 0 && (
              <div className="pt-3 mt-2 border-t border-border">
                <p className="text-2xs font-medium text-text-tertiary uppercase tracking-wide mb-2">
                  Custom Fields
                </p>
                <div className="space-y-3">
                  {metadataFields.map((field) => (
                    <div key={field.id} className="flex flex-col gap-1.5">
                      <label className="text-xs text-text-secondary flex items-center gap-1">
                        {field.name}
                        {field.required && <span className="text-status-error">*</span>}
                      </label>
                      {canEditStatus ? (
                        <CustomFieldInput
                          field={field}
                          value={customValues[field.id]}
                          onChange={(v) => handleCustomFieldChange(field.id, v)}
                        />
                      ) : (
                        <span className="text-xs text-text-primary">
                          {formatCustomFieldValue(customValues[field.id])}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )

  /**
   * The composer. Focusing it pauses the video and stamps the playhead
   * timecode into the field (comment-input.tsx) — the owner's "play to a
   * certain point, hit comment and the video automatically stops at that
   * point and gives the user that timecode".
   */
  const commentInputNode =
    activeTab === 'comments' && canComment ? (
      <CommentInput
        assetId={asset.id}
        projectId={asset.project_id}
        assetType={asset.asset_type}
        onSubmit={handleSubmitComment}
        annotationData={annotationData}
      />
    ) : null

  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden">
      {/* ─── Top bar ────────────────────────────────────────────────────
          §228 — two clearly separated jobs on the left and right, and the
          asset navigation nowhere near the back button.

          What the owner reported from a 390px iPhone: "once inside an
          asset on mobile the only way out is the browser's Back, because
          the back button is at the same location as the
          switch-between-items buttons". He was right about the cause and
          understating the effect — the right-hand group (version, compare,
          new version, status, rating, share, download, panel toggle) is
          ~700px wide, so at 390px the asset name was squeezed to zero and
          the back arrow and the previous-asset chevron ended up adjacent,
          reading as one "‹‹" control. The panel toggle was the LAST item
          of that overflowing row, which means the Comments/Fields panel
          could not be opened at all.

          How it degrades is a CONTAINER query on this bar
          (`.viewer-topbar`, globals.css), not a window breakpoint: what
          decides is how wide THIS bar is, and that depends on the sidebar
          rail as well as the window. Order: labels drop, then the
          secondary actions fold into the `⋯` menu, then the asset nav
          takes a row of its own, then (at `md`+ only) the right group
          does too. `flex-wrap` is the floor under all of it — if a band is
          a pixel short something wraps rather than going out of reach. */}
      <div
        data-testid="viewer-top-bar"
        // `flex-wrap` at EVERY width, with no `md:flex-nowrap` to undo it:
        // the container query's last two steps work by giving a group
        // `flex-basis: 100%`, and on a nowrap row that does not wrap it —
        // it makes the group 100% wide and pushes the next one past the
        // right edge. Measured: with `md:flex-nowrap` the prev/next group
        // landed at x=1032 on a 768px touch tablet, i.e. 264px off-screen.
        // Wrapping changes nothing at 1280/1440, where everything fits on
        // one line; it is only the floor under the steps below.
        // §228b item 3a — `max-md:min-h-11 max-md:px-2`: below `md` this is
        // ONE 44px row ([Back][name…][‹ n/N ›][⋯]) rather than a 48px row
        // plus a second 44px row for the navigation, which is 92px of a
        // 844px screen gone before the player starts. `min-h-11` and not a
        // fixed height: Back keeps its 44px hit area and sets the row.
        className="viewer-topbar flex flex-wrap items-center justify-between gap-y-1 border-b border-border px-3 max-md:px-2 min-h-[48px] max-md:min-h-11 bg-bg-secondary shrink-0"
      >
        {/* Left: leave this asset, then which asset it is */}
        <div className="vbar-left flex items-center gap-1 min-w-0 flex-1">
          {/* Back to the folder this asset lives in, not the project root
              (§179). Built from `asset.folder_id` rather than
              `router.back()`: history only holds the right entry when the
              user clicked through to get here, and this page is regularly
              opened cold — a shared link to one asset, a refresh, a new
              tab. Reconstructing the destination is deterministic however
              the viewer was reached.

              Same `?folder=` shape the header breadcrumb above already
              builds from the same field, and the project page derives
              `currentFolderId` from that param on every render, so landing
              on it cold renders the folder and its full crumb trail.

              §228 — below `md` it also says the word "Back". An arrow on
              its own, four pixels from a prev-asset chevron, is what the
              owner read as one control; at `md`+ the word is hidden and
              the 28px icon button is exactly what it was. */}
          <Link
            href={`/projects/${asset.project_id}${asset.folder_id ? `?folder=${asset.folder_id}` : ''}`}
            aria-label="Back to folder"
            data-testid="viewer-back"
            // §228b item 3g — Back is on the PRIMARY list and keeps 44x44
            // (`viewer-tap`); only its horizontal padding gives, to buy
            // width for the asset name now that the navigation shares the
            // row.
            className="viewer-tap flex items-center justify-center gap-1.5 h-7 w-7 max-md:w-auto max-md:px-2.5 max-md:pl-1.5 max-md:pr-2 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors shrink-0"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" />
            {/* §228c item 6 — `vbar-back-label` is the hook that brings
                the word back at 844px wide on a phone lying on its side,
                where `md:hidden` would have hidden it (globals.css). */}
            <span className="vbar-back-label md:hidden text-[13px] font-medium">Back</span>
          </Link>

          {/* Asset name only */}
          <span className="text-[13px] text-text-primary font-medium truncate">
            {asset.name}
          </span>
        </div>

        {/* Asset navigation. Its own group, and at narrow widths its own
            ROW (`.vbar-nav`, ordered last so it wraps below the bar rather
            than between the name and the actions). */}
        {totalAssets > 1 && (
          <div
            data-testid="viewer-asset-nav"
            className="vbar-nav flex items-center gap-1 shrink-0"
          >
            {/* §228b item 3g — `viewer-tap-36`, not `viewer-tap`: these
                are not on the primary list, so below `md` they are 36px
                hit areas rather than 44px ones. That is the 16px that lets
                the navigation share the Back row at all. A 768px touch
                tablet still gets 44, and a mouse still gets 28. */}
            <button
              onClick={() => prevAsset && navigateAsset(prevAsset.id)}
              disabled={!prevAsset}
              data-testid="viewer-prev-asset"
              aria-label="Previous asset"
              className="viewer-tap-36 flex items-center justify-center h-7 w-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              title="Previous asset (←)"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            {/* §228b item 3a — "53 of 53" is wider than "53/53", and that
                difference is what buys the asset name its width now that
                the navigation shares the row. The owner's own sketch for
                this row writes it `‹ n/N ›`.

                The `md`+ branch is a FRAGMENT holding the same three
                children the span had before — `{n}`, the literal " of ",
                `{N}` — and not one interpolated string. Collapsing them
                into a single text node moved the glyphs by a subpixel and
                showed up as an 85px antialiasing diff in the 1280 and
                1024 desktop screenshots, which is above the 32px
                same-build noise floor. */}
            <span
              data-testid="viewer-asset-counter"
              className="text-xs text-text-secondary tabular-nums px-1 max-md:px-0.5"
            >
              {phoneChrome ? `${currentIndex + 1}/${totalAssets}` : <>{currentIndex + 1} of {totalAssets}</>}
            </span>
            <button
              onClick={() => nextAsset && navigateAsset(nextAsset.id)}
              disabled={!nextAsset}
              data-testid="viewer-next-asset"
              aria-label="Next asset"
              className="viewer-tap-36 flex items-center justify-center h-7 w-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              title="Next asset (→)"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Right: version, share, sidebar toggle.
            §228b item 3a — `max-md:flex-none`: below `md` this group holds
            nothing but the 36px `⋯` button, and `flex-1` was handing it an
            equal share of the bar's free space with the group holding the
            asset NAME. Measured at 360px: the name had 49px with `flex-1`
            and 131px without it, against the ~96px the owner set as the
            condition for putting the navigation in this same row. At `md`+
            the group is full of controls and keeps `flex-1`, so the
            desktop bar is untouched. */}
        <div className="vbar-right flex items-center gap-2 shrink-0 flex-1 max-md:flex-none justify-end">
          {/* Hidden file input for new version upload */}
          <input
            ref={versionFileInputRef}
            type="file"
            className="hidden"
            accept={acceptByType[asset.asset_type] ?? '*/*'}
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file || !asset) return
              startVersionUpload(file, asset.id, asset.name, asset.project_id)
              e.target.value = ''
              // Refetch versions after a short delay to show the new uploading version
              setTimeout(() => refetchVersions(), 800)
            }}
          />
          {/* §228 — on a phone these three live at the top of the Fields
              tab instead (same components, same handlers, same gating):
              "the buttons up top for version, draft, voting etc. should
              move to the comments/fields tab in mobile view". */}
          {!phoneChrome && (
            <VersionSwitcher
              versions={versions}
              canDeleteVersion={canDeleteVersion}
              onDeleteVersion={handleDeleteVersion}
              newVersionIds={liveVersions.newVersionIds}
              removedVersions={removedVersions}
              onRestoreVersion={handleRestoreVersion}
            />
          )}
          {asset && canCompare(asset.asset_type, versions) && (
            <button
              onClick={openCompare}
              className="vbar-inline inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 text-xs font-medium border border-border text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors"
              title="Compare versions"
            >
              <GitCompareArrows className="h-3.5 w-3.5" />
              <span className="vbar-label">Compare</span>
            </button>
          )}
          <button
            onClick={() => versionFileInputRef.current?.click()}
            className="vbar-inline inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 text-xs font-medium border border-border text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors"
            title="Upload new version"
          >
            <Upload className="h-3.5 w-3.5" />
            <span className="vbar-label">New Version</span>
          </button>
          {!phoneChrome && displayStatus && (
            <StatusDropdown
              status={displayStatus}
              onChange={canEditStatus ? handleStatusChange : undefined}
              readOnly={!canEditStatus}
              canArchive={canArchive}
              className={
                canEditStatus
                  ? 'bg-transparent border-border text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors'
                  : undefined
              }
            />
          )}
          {!phoneChrome && (canVote || ratingCount > 0) && (
            <div className="inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 border border-border">
              <StarRating
                value={myRating}
                onChange={canVote ? handleRate : undefined}
                readOnly={!canVote}
                size="sm"
              />
              {ratingCount > 0 && (
                <span className="text-xs text-text-secondary tabular-nums">{avgRating?.toFixed(1)}</span>
              )}
            </div>
          )}
          {/* ONE instance, controlled. Its inline trigger hides when the
              bar runs out of room; the `⋯` menu then opens this same
              panel, which stays anchored to the bar's right edge because
              the (now zero-width) wrapper is still in the row. */}
          <ShareDialog
            assetId={asset.id}
            assetName={asset.name}
            projectId={projectId}
            asset={asset}
            open={shareOpen}
            onOpenChange={setShareOpen}
            triggerClassName="vbar-inline"
          />
          {/* One button, not two: a plain click when there's nothing to grade,
              a dropdown ("Download" / "Download with <LUT name>") the moment
              a LUT is actually selected on this (video) asset. Video only —
              the graded path is an ffmpeg encode. */}
          {lut.supported && lut.selectedId && asset.asset_type === 'video' ? (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  disabled={exporting}
                  className="vbar-inline viewer-tap flex items-center justify-center h-8 w-8 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-60"
                  title={exportError ?? 'Download'}
                >
                  {exporting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" />
                  )}
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={4}
                  className="z-[100] w-56 rounded-lg border border-border bg-bg-elevated shadow-xl py-1"
                >
                  <DropdownMenu.Item
                    onSelect={handlePlainDownload}
                    className="flex items-center gap-2 px-2.5 py-1.5 text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
                  >
                    Download
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={handleGradedDownload}
                    className="flex items-center gap-2 px-2.5 py-1.5 text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
                  >
                    Download with currently displayed LUT
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          ) : (
            <button
              onClick={handlePlainDownload}
              className="vbar-inline viewer-tap flex items-center justify-center h-8 w-8 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors"
              title="Download"
            >
              <Download className="h-4 w-4" />
            </button>
          )}

          {/* ─── The `⋯` overflow menu ───────────────────────────────────
              Hidden by default; shown by the container query once the
              inline actions above have been hidden, so each action is in
              exactly one place at any given width and every one of them
              calls the SAME handler the inline button does. */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="viewer-overflow-trigger"
                aria-label="More actions"
                title="More actions"
                className="vbar-more viewer-tap-36 shrink-0 items-center justify-center h-8 w-8 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors"
              >
                <MoreHorizontal className="h-5 w-5" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                data-testid="viewer-overflow-menu"
                align="end"
                sideOffset={6}
                collisionPadding={8}
                className="z-[100] w-60 rounded-xl border border-border bg-bg-elevated shadow-2xl py-1.5"
              >
                <DropdownMenu.Item
                  onSelect={() => setShareOpen(true)}
                  className="flex min-h-11 items-center gap-2.5 mx-1 px-2.5 rounded-lg text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
                >
                  <Share2 className="h-4 w-4 text-text-tertiary" />
                  Share
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={handlePlainDownload}
                  className="flex min-h-11 items-center gap-2.5 mx-1 px-2.5 rounded-lg text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
                >
                  <Download className="h-4 w-4 text-text-tertiary" />
                  Download
                </DropdownMenu.Item>
                {/* The graded variant appears on exactly the same condition
                    the inline dropdown's second item does. */}
                {lut.supported && lut.selectedId && asset.asset_type === 'video' && (
                  <DropdownMenu.Item
                    onSelect={handleGradedDownload}
                    disabled={exporting}
                    className="flex min-h-11 items-center gap-2.5 mx-1 px-2.5 rounded-lg text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer data-[disabled]:opacity-50"
                  >
                    {exporting ? (
                      <Loader2 className="h-4 w-4 animate-spin text-text-tertiary" />
                    ) : (
                      <Download className="h-4 w-4 text-text-tertiary" />
                    )}
                    Download with currently displayed LUT
                  </DropdownMenu.Item>
                )}
                {asset && canCompare(asset.asset_type, versions) && (
                  <DropdownMenu.Item
                    onSelect={openCompare}
                    className="flex min-h-11 items-center gap-2.5 mx-1 px-2.5 rounded-lg text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
                  >
                    <GitCompareArrows className="h-4 w-4 text-text-tertiary" />
                    Compare
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item
                  onSelect={() => versionFileInputRef.current?.click()}
                  className="flex min-h-11 items-center gap-2.5 mx-1 px-2.5 rounded-lg text-xs text-text-primary outline-none data-[highlighted]:bg-bg-hover cursor-pointer"
                >
                  <Upload className="h-4 w-4 text-text-tertiary" />
                  New Version
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          {/* The panel toggle. NOT in the `⋯` menu and never hidden: it was
              the last item of an overflowing row, which is how it ended up
              off-screen on a phone with the panel unopenable. Not rendered
              at all below `md`, where there is no drawer to toggle — the
              panel is simply the lower half of the screen. */}
          {!phoneChrome && (
            <button
              onClick={() => setSidebarOpen((p) => !p)}
              data-testid="viewer-panel-toggle"
              className={cn(
                'viewer-tap flex items-center justify-center h-8 w-8 rounded-md transition-colors',
                sidebarOpen
                  ? 'bg-bg-hover text-text-primary'
                  : 'text-text-tertiary hover:text-text-primary hover:bg-bg-hover',
              )}
              title="Toggle sidebar"
            >
              <Columns2 className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* ─── Main content: viewer + sidebar ────────────────────────────── */}
      {/* Compare REPLACES the viewer rather than layering over it: leaving the
          normal player mounted would keep a third <video> alive behind the
          overlay, still driving the shared review store both compare panes
          are deliberately detached from. */}
      {compareOpen && asset && currentVersion && canCompare(asset.asset_type, versions) ? (
        <CompareOverlay
          asset={asset}
          versions={versions}
          rightVersion={currentVersion}
          onClose={closeCompare}
          canComment={canComment}
        />
      ) : (
        compactLandscape ? (
        /* ─── A phone on its side: two columns ──────────────────────
           §228c item 6. The owner: "if flipped on the side the view is
           really messy. I don't know how to fix this though."

           What he was looking at is the DESKTOP viewer: 844px wide is
           above `md`, so landscape fell through to the layout built for a
           monitor — and that layout spends height it does not have. In
           390px (≈280 once Safari's own bars are drawn) it gave the video
           ~320px of letterbox, the full desktop transport row, and no
           comments panel at all.

           Landscape has the opposite problem from portrait: plenty of
           width, almost no height. So the panel goes BESIDE the player
           rather than under it, and nothing stacks:

             │ ← Back   name       ‹ 26/53 ›   ⋯ │  ≤ 40px
             │                      │               │
             │   player, 100% of     │  Comments │   │  tabs
             │   what is left        │  …list…       │
             │  [▶ 0:04 ⚙ ⛶]          │  [composer]    │

           No drawer, no toggle, no bottom sheet: both columns are always
           on screen, which is the whole point of using the width.

           `min-w-[300px]` on the panel and `flex-1` on the player, not a
           40/60 split: at 667px (an iPhone SE on its side) 40% is 267px,
           which is too narrow for a comment with an avatar and a
           timecode. 300 is measured against this app's own comment row.

           `env(safe-area-inset-*)`: in landscape the notch and the home
           indicator are on the LEFT and RIGHT edges, exactly where this
           layout puts the Back button and the composer. UNTESTED —
           Chromium's emulation reports 0 for every inset (see the report).
        */
        <div
          data-testid="viewer-landscape-layout"
          data-keyboard={keyboardInset > 0 ? 'open' : 'closed'}
          className="viewer-landscape flex flex-1 overflow-hidden min-h-0"
        >
          <div
            data-testid="viewer-landscape-media"
            className="flex min-w-0 flex-1 flex-col bg-bg-primary overflow-hidden"
          >
            {renderMediaViewer()}
          </div>

          {/* The panel. `w-[40%]` with a 300px floor, and `shrink-0` so a
              long comment cannot squeeze it — or the player — anywhere. */}
          <div
            data-testid="viewer-landscape-panel"
            className="flex w-[40%] min-w-[300px] shrink-0 flex-col overflow-hidden border-l border-border bg-bg-secondary"
            // The keyboard covers most of 390px. The panel keeps the
            // composer at its own bottom edge and lets the LIST scroll in
            // what is left, rather than pushing the composer off-screen.
            style={
              keyboardInset > 0
                ? ({ paddingBottom: keyboardInset } as CSSProperties)
                : undefined
            }
          >
            {panelTabs}
            <div data-testid="viewer-landscape-body" className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {panelBody}
            </div>
            {commentInputNode}
          </div>
        </div>
      ) : (
        portraitPhone ? (
        /* ─── Phones: one screen, no drawer ──────────────────────────────
           §228 A1, the layout the owner asked for by name: "show the
           comments and fields tabs underneath the player like Frame.io
           does". Player pinned at the top at the media's own aspect ratio
           and capped so there is always a list below it, the tab switch
           directly under the transport row, the active tab scrolling in
           what is left, and the composer pinned to the bottom.

           No drawer, no toggle, no scrim, no bottom tab bar — there is
           nothing to switch between at this width, so the panel is simply
           the lower half of the page.

           `paddingBottom` is the band iOS Safari's keyboard covers, which
           the layout viewport does not report (see use-keyboard-inset).
           Without it the composer sits behind the keyboard the moment it
           is focused — which is every time it is used. */
        <div
          data-testid="viewer-phone-layout"
          data-keyboard={keyboardInset > 0 ? 'open' : 'closed'}
          className="flex flex-1 flex-col overflow-hidden min-h-0"
          // `--kb` as well as the padding: the padding is what lifts the
          // composer clear of the keyboard, and `--kb` is what tells the
          // player above to give up the height that costs. Without the
          // second half the player (which is `shrink-0`, so it keeps its
          // aspect ratio) simply overflowed the shortened box and pushed
          // the composer back under the keyboard.
          style={
            keyboardInset > 0
              ? ({ paddingBottom: keyboardInset, '--kb': `${keyboardInset}px` } as CSSProperties)
              : undefined
          }
        >
          <div
            data-testid="viewer-phone-media"
            data-media={asset.asset_type}
            className="viewer-phone-media flex shrink-0 flex-col bg-bg-primary overflow-hidden"
          >
            {renderMediaViewer()}
          </div>

          {panelTabs}

          <div
            data-testid="viewer-phone-panel"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            {panelBody}
          </div>

          {commentInputNode}
        </div>
      ) : (
      <div className="flex flex-1 overflow-hidden min-h-0">
        {/* Far left: LUT panel. Its own column between the nav and the frame,
            so it pushes the frame over instead of floating above it. */}
        {lutSidebarOpen && lut.supported && asset && (
          <LutSidebar
            luts={lut.luts}
            selectedId={lut.selectedId}
            onSelect={(id) => {
              // Purely local preview. Writing it as the team-wide grade is a
              // separate, explicit action -- and the backend rejects it
              // outright for a LUT that isn't shared into this project.
              lut.select(id)
            }}
            onClose={toggleLutSidebar}
            isLoading={lut.isLoading || lut.isLoadingCube}
          />
        )}

        {/* Left: viewer column */}
        <div className="flex-1 flex flex-col bg-bg-primary overflow-hidden min-w-0">
          {/* Media viewer */}
          {renderMediaViewer()}
        </div>

        {/* §224 — the scrim, below `xl` only. */}
        {sidebarOpen && (
          <div
            data-testid="viewer-panel-scrim"
            className="fixed inset-0 z-30 bg-black/50 xl:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}

        {/* Right: comments sidebar.
            §224 — ONE element: a drawer over the player below `xl`, the
            same in-flow 360px column at `xl`+. It used to be in flow at
            every width, so on a 768px tablet the player got 408px and on a
            390px phone it got 30px. The toggle in the top bar was always
            visible and always worked; what it did below `xl` was unusable.
            §228 — below `md` this element is not rendered at all; the
            phone branch above is that width's whole answer. */}
        {sidebarOpen && (
          <div
            data-testid="viewer-right-panel"
            className="fixed inset-y-0 right-0 z-40 flex w-[360px] max-w-[90vw] flex-col overflow-hidden border-l border-border bg-bg-secondary shadow-2xl animate-in slide-in-from-right-2 duration-150 xl:static xl:z-auto xl:w-[360px] xl:max-w-none xl:shrink-0 xl:shadow-none">
            {/* Tabs (Frame.io pill style) */}
            {panelTabs}

            {/* Content */}
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              {panelBody}
              {commentInputNode}
            </div>
          </div>
        )}
      </div>
      )
      )
      )}

      {/* §238 — the confirm behind the panel's "Delete this version".
          Same dialog component and same delete call as the version
          menu's; different words, because an incomplete upload has no
          comments to hide and its number comes back. */}
      <ConfirmDialog
        open={confirmIncompleteDelete}
        onOpenChange={(open) => {
          setConfirmIncompleteDelete(open)
          if (!open) setIncompleteDeleteError(null)
        }}
        title={`Delete v${currentVersion?.version_number ?? ''}?`}
        description={
          <>
            This version was never fully uploaded, so there is nothing in it
            to lose. Removing it frees v{currentVersion?.version_number} for
            your next upload of this file.
            {incompleteDeleteError && (
              <span className="mt-2 block text-status-error">
                {incompleteDeleteError}
              </span>
            )}
          </>
        }
        confirmLabel="Delete version"
        variant="danger"
        onConfirm={async () => {
          if (!currentVersion) return
          try {
            await handleDeleteVersion(currentVersion)
          } catch (err) {
            // The server's own message — a 409 `version_has_object`, a
            // 403, a 404 — read for themselves, and the dialog stays open
            // when onConfirm throws.
            setIncompleteDeleteError(
              err instanceof Error ? err.message : 'Could not delete this version.',
            )
            throw err
          }
        }}
      />
    </div>
  )
}

export default function ReviewPage({
     params,
}: {
  params: { id: string; assetId: string }
}) {
  const { id: projectId, assetId } = params

  return (
    <ReviewProvider assetId={assetId}>
      <ReviewScreenInner projectId={projectId} />
    </ReviewProvider>
  )
}
