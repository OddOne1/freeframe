'use client'

import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Columns2, FlipHorizontal2, MessageSquare, Volume2, VolumeX, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useReviewStore } from '@/stores/review-store'
import { useAuthStore } from '@/stores/auth-store'
import { useComments, type ShareCommentAccess } from '@/hooks/use-comments'
import { useStreamUrl } from '@/hooks/use-stream-url'
import { localTime, parseOffsetParam, type SideTiming } from '@/lib/compare-time'
import { CompareVersionSelect } from './compare-version-select'
import { CompareScrubber, type ScrubberMarker } from './compare-scrubber'
import { useSyncedTransport } from './use-synced-transport'
import { useSharedTransform } from './use-shared-transform'
import { WipeViewer } from './wipe-viewer'
import { CompareImageStage } from './compare-image-stage'
import { CompareVideoStage } from './compare-video-stage'
import { CompareZoomControls } from './compare-zoom-controls'
import { AnnotationOverlay } from '@/components/review/annotation-overlay'
import { AnnotationCanvas } from '@/components/review/annotation-canvas'
import { VideoFrameConstraint } from '@/components/review/video-player'
import { ImageFrameConstraint } from '@/components/review/image-frame-constraint'
// NOTE: upstream also passes `exportVersionId` to CommentPanel here, for its
// comment-EXPORT feature (CSV/EDL). This fork has no comment export, so the
// prop does not exist on our CommentPanel and is not passed — see the note
// at CommentPanelProps.
import { CommentPanel } from '@/components/review/comment-panel'
import { CommentInput } from '@/components/review/comment-input'
import type { AssetResponse, AssetVersion } from '@/types'

interface CompareOverlayProps {
  asset: AssetResponse
  versions: AssetVersion[]
  rightVersion: AssetVersion
  onClose(): void
  /** Mirror of the page's role gate — comment inputs render only when true. */
  canComment?: boolean
  /** Set on a share link: streams and comments go through the link. */
  share?: ShareCommentAccess
  /** Where a right-pane switch is reported; defaults to the review store. */
  onRightVersionChange?: (v: AssetVersion) => void
}

function mediaOf(v: AssetVersion | null | undefined): { fps?: number | null; duration_seconds?: number | null } {
  // AssetVersion embeds media metadata as `files` (MediaFile[], types/index.ts);
  // fps / duration_seconds live on the first entry.
  return (v as { files?: Array<{ fps?: number | null; duration_seconds?: number | null }> })?.files?.[0] ?? {}
}

/** Fullscreen two-version compare. Chrome: select A, (image mode toggle), select B, close. */
export function CompareOverlay({ asset, versions, rightVersion, onClose, canComment = true, share, onRightVersionChange }: CompareOverlayProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const storeSetCurrentVersion = useReviewStore((s) => s.setCurrentVersion)
  const setCurrentVersion = onRightVersionChange ?? storeSetCurrentVersion
  const setActiveAnnotation = useReviewStore((s) => s.setActiveAnnotation)
  const setFocusedCommentId = useReviewStore((s) => s.setFocusedCommentId)
  // Remount key for the per-pane AnnotationOverlays (page.tsx idiom) so a
  // re-click on the same comment re-runs the canvas sizing effect.
  const focusedCommentId = useReviewStore((s) => s.focusedCommentId)
  const setIsDrawingMode = useReviewStore((s) => s.setIsDrawingMode)
  const setPendingAnnotation = useReviewStore((s) => s.setPendingAnnotation)
  const { user } = useAuthStore()

  // Isolate compare from the shared review store's annotation/drawing signals:
  // - on MOUNT clear isDrawingMode/pendingAnnotation so a stale unsubmitted
  //   drawing from the normal viewer can't leak into compare;
  // - on UNMOUNT clear everything CommentPanel may have written (it has no prop
  //   override for focusedCommentId/activeAnnotation) so the normal view's
  //   remounted AnnotationOverlay doesn't show a stale drawing. Unmount-scoped:
  //   covers ESC, the X button, and browser-back param stripping.
  React.useEffect(() => {
    setIsDrawingMode(false)
    setPendingAnnotation(null)
    return () => {
      setActiveAnnotation(null)
      setFocusedCommentId(null)
      setIsDrawingMode(false)
      setPendingAnnotation(null)
    }
  }, [setActiveAnnotation, setFocusedCommentId, setIsDrawingMode, setPendingAnnotation])

  const ready = React.useMemo(
    () => versions.filter((v) => v.processing_status === 'ready').sort((a, b) => a.version_number - b.version_number),
    [versions],
  )

  // BOTH sides come from the URL (upstream #299). The left always did; the
  // right lived only in the review store, while offA/offB lived in the URL —
  // so a reload or a pasted compare link restored the left version and both
  // offsets faithfully and silently reset the right pane to the asset's
  // newest version. That is the wrong pair, with the previous pair's trims
  // still applied, and it looks like a successful restore.
  const compareParam = searchParams.get('compare')
  const compareRightParam = searchParams.get('compareRight')
  const rightFromUrl = ready.find((v) => v.id === compareRightParam) ?? null
  const right = rightFromUrl ?? rightVersion
  const fallbackLeft =
    [...ready].reverse().find((v) => v.version_number < right.version_number) ??
    ready.find((v) => v.id !== right.id) ?? null
  const left = ready.find((v) => v.id === compareParam) ?? fallbackLeft

  // Keep the page underneath in step with what the URL restored, so closing
  // compare lands on the version the right pane was actually showing rather
  // than the one the store happened to hold. Only when they disagree — an
  // unconditional write would loop against setCurrentVersion's own re-render.
  React.useEffect(() => {
    if (rightFromUrl && rightFromUrl.id !== rightVersion.id) setCurrentVersion(rightFromUrl)
  }, [rightFromUrl, rightVersion.id, setCurrentVersion])

  const isVideo = asset.asset_type === 'video'
  // The DEFAULT differs by media type, and deliberately so. Images have always
  // opened in wipe; video has always opened side-by-side (it ignored `mode`
  // entirely until video wipe existed). Now that video honours the param, a
  // single shared default would silently change what every existing compare
  // link and every plain Compare click shows for video. Explicit values in the
  // URL win for both, so one `mode` param still drives both media types.
  const modeParam = searchParams.get('mode')
  const mode: 'wipe' | 'sbs' = isVideo
    ? (modeParam === 'wipe' ? 'wipe' : 'sbs')
    : (modeParam === 'sbs' ? 'sbs' : 'wipe')
  const offA = parseOffsetParam(searchParams.get('offA'))
  const offB = parseOffsetParam(searchParams.get('offB'))

  const writeParams = React.useCallback(
    (mutate: (p: URLSearchParams) => void) => {
      const p = new URLSearchParams(searchParams.toString())
      mutate(p)
      router.replace(`${pathname}?${p.toString()}`, { scroll: false })
    },
    [router, pathname, searchParams],
  )

  // Streams
  const { url: urlA, error: streamErrA } = useStreamUrl(asset.id, left?.id ?? null, share)
  const { url: urlB, error: streamErrB } = useStreamUrl(asset.id, right.id, share)

  // Timings — ONE source shared by the transport, scrubber, localTime and markers.
  // Stored metadata first; reactive element-duration fallback (below) for
  // pre-backfill files whose MediaFile rows lack duration_seconds.
  const mediaA = mediaOf(left)
  const mediaB = mediaOf(right)
  // The SCRUBBER's frame-step is one number by nature: it steps along the
  // shared timeline, which has no per-side frame rate. Kept blended for that.
  const fps = mediaB.fps ?? mediaA.fps ?? null

  const [elemDur, setElemDur] = React.useState<{ a: number | null; b: number | null }>({ a: null, b: null })

  const timingA: SideTiming = { offset: offA, duration: mediaA.duration_seconds ?? elemDur.a ?? 0 }
  const timingB: SideTiming = { offset: offB, duration: mediaB.duration_seconds ?? elemDur.b ?? 0 }

  // Exclusive-unmute audio: at most one side is ever audible. 'b' preserves
  // the pre-existing default (side B carried audio, hardcoded). Declared
  // before the transport: the audible side is the transport's clock master
  // (its media clock owns T, so it never receives audible corrective seeks).
  const [audioSide, setAudioSide] = React.useState<'a' | 'b' | 'none'>('b')

  const transport = useSyncedTransport({
    urlA: isVideo ? urlA : null,
    urlB: isVideo ? urlB : null,
    timingA,
    timingB,
    audibleSide: isVideo ? (audioSide === 'none' ? null : audioSide) : null,
    // PER SIDE, not the blended value above (upstream #183). Each pane's
    // paused drift tolerance has to be ~one of its OWN frames; feeding both
    // a single blended rate gives the mismatched side a tolerance that is
    // not a real frame of its media, and every paused tick re-seeks a
    // decoder that was already correct.
    fpsA: mediaA.fps ?? null,
    fpsB: mediaB.fps ?? null,
  })

  // §117 — everything that can stop a pane playing, in one message per pane.
  //
  // Only the stream-URL fetch was ever surfaced. The player's own error (HLS
  // fatal errors, decode failures) and a rejected play() were both dropped on
  // the floor, so a pane that fetched a URL successfully and then failed to
  // play anything showed nothing at all and logged nothing -- while the
  // scrubber kept moving, because the transport clock does not depend on the
  // media. Ordered most-specific first: a fetch that never returned a URL is
  // a different problem from media that will not decode.
  const paneErrorA = streamErrA
    ? 'This version could not be loaded.'
    : transport.playerA.error || transport.playErrorA || null
  const paneErrorB = streamErrB
    ? 'This version could not be loaded.'
    : transport.playerB.error || transport.playErrorB || null

  // Reactive element-duration fallback: re-render when metadata loads (a render-time
  // videoRef.current?.duration read would go stale while paused).
  const videoRefA = transport.playerA.videoRef
  const videoRefB = transport.playerB.videoRef
  React.useEffect(() => {
    if (!isVideo) return
    const sides: Array<['a' | 'b', HTMLVideoElement | null]> = [
      ['a', videoRefA.current],
      ['b', videoRefB.current],
    ]
    const cleanups: Array<() => void> = []
    for (const [side, el] of sides) {
      if (!el) continue
      const update = () => {
        const d = Number.isFinite(el.duration) ? el.duration : null
        setElemDur((prev) => (prev[side] === d ? prev : { ...prev, [side]: d }))
      }
      el.addEventListener('loadedmetadata', update)
      el.addEventListener('durationchange', update)
      update() // metadata may already be loaded
      cleanups.push(() => {
        el.removeEventListener('loadedmetadata', update)
        el.removeEventListener('durationchange', update)
      })
    }
    return () => cleanups.forEach((fn) => fn())
  }, [isVideo, urlA, urlB, videoRefA, videoRefB])

  // Per-side comments
  const sideA = useComments(asset.id, left?.id ?? null, share)
  const sideB = useComments(asset.id, right.id, share)
  const [panelAOpen, setPanelAOpen] = React.useState(false)
  const commentsShown = share?.showComments ?? true
  const [panelBOpen, setPanelBOpen] = React.useState(commentsShown)

  // Annotation AUTHORING: at most one pane draws at a time (the Fabric canvas is
  // a module-level singleton — a second mounted AnnotationCanvas disposes the
  // first). `drawingSide` names that pane; the active pane's CommentInput shows
  // the drawing toolbar and an AnnotationCanvas mounts over that pane, in the
  // SAME VideoFrameConstraint / image container the display overlay uses, so the
  // saved drawing aligns with how it later renders. Available for video and
  // image side-by-side; image wipe stays display-only (one ambiguous stage).
  const canAuthor = isVideo || mode === 'sbs'
  // Per-pane image refs — ImageFrameConstraint measures these so each side's
  // annotations live in that image's frame, not the pane's letterboxed box.
  const imgARef = React.useRef<HTMLImageElement>(null)
  const imgBRef = React.useRef<HTMLImageElement>(null)
  const [drawingSide, setDrawingSide] = React.useState<'a' | 'b' | null>(null)
  const toggleDrawing = React.useCallback(
    (side: 'a' | 'b') => setDrawingSide((prev) => (prev === side ? null : side)),
    [],
  )
  // Drive the shared drawing store from drawingSide (AnnotationCanvas/useDrawing
  // read the store). Resetting pendingAnnotation on every change clears a stale
  // drawing when switching panes or exiting — so it can't attach to the next
  // comment on the other side.
  React.useEffect(() => {
    setIsDrawingMode(drawingSide !== null)
    setPendingAnnotation(null)
  }, [drawingSide, setIsDrawingMode, setPendingAnnotation])
  // Exit authoring when the surface it lived on goes away: playback starts (the
  // frame moves out from under a frame-anchored drawing), the active pane's panel
  // closes, or the image mode flips to wipe (no per-pane canvas there).
  React.useEffect(() => {
    if (!canAuthor) setDrawingSide(null)
    else if (drawingSide === 'a' && !panelAOpen) setDrawingSide(null)
    else if (drawingSide === 'b' && !panelBOpen) setDrawingSide(null)
  }, [canAuthor, drawingSide, panelAOpen, panelBOpen])

  // Per-side annotation DISPLAY. Component-local so it dies with the overlay:
  // never written to the store, whose activeAnnotation the normal view's overlay
  // reads. lastAnnotationSide picks which drawing the single wipe stage shows.
  // (Authoring is separate — see drawingSide above.)
  const [annotationA, setAnnotationA] = React.useState<Record<string, unknown> | null>(null)
  const [annotationB, setAnnotationB] = React.useState<Record<string, unknown> | null>(null)
  const [lastAnnotationSide, setLastAnnotationSide] = React.useState<'a' | 'b' | null>(null)
  const showAnnotationFor = React.useCallback(
    (side: 'a' | 'b', drawing: Record<string, unknown> | null) => {
      if (side === 'a') setAnnotationA(drawing)
      else setAnnotationB(drawing)
      // Showing a drawing claims the wipe stage for this side; clearing one
      // releases it only if this side held it (the other side keeps its claim).
      setLastAnnotationSide((prev) => (drawing ? side : prev === side ? null : prev))
    },
    [],
  )
  // Normal-player parity: starting playback clears the shown drawing — a
  // frame-anchored annotation must not sit over moving video. Every play
  // trigger (scrubber button, space key) funnels through transport.isPlaying.
  React.useEffect(() => {
    if (!transport.isPlaying) return
    setAnnotationA(null)
    setAnnotationB(null)
    setLastAnnotationSide(null)
    setDrawingSide(null)
  }, [transport.isPlaying])
  // Belt-and-braces: enforce exclusive audio directly on the elements every render.
  // React's muted prop updates are unreliable in some browsers (facebook/react#10389),
  // and HLS re-attachment must never resurrect audio on a muted side.
  React.useEffect(() => {
    const a = transport.playerA.videoRef.current
    const b = transport.playerB.videoRef.current
    if (a) a.muted = audioSide !== 'a'
    if (b) b.muted = audioSide !== 'b'
  })

  const markersA: ScrubberMarker[] = sideA.comments
    .filter((c) => c.timecode_start != null && !c.resolved)
    .map((c) => ({
      id: c.id, tc: c.timecode_start as number,
      authorName: c.author?.name ?? c.guest_author?.name ?? (c as { author_label?: string }).author_label ?? 'Unknown',
      body: c.body, hasAnnotation: Boolean(c.annotation),
    }))
  const markersB: ScrubberMarker[] = sideB.comments
    .filter((c) => c.timecode_start != null && !c.resolved)
    .map((c) => ({
      id: c.id, tc: c.timecode_start as number,
      authorName: c.author?.name ?? c.guest_author?.name ?? (c as { author_label?: string }).author_label ?? 'Unknown',
      body: c.body, hasAnnotation: Boolean(c.annotation),
    }))

  // Marker click (mirrors progress-bar.tsx's CommentMarker click, adapted to
  // compare's two panes): seek pane-local, pause if playing, focus the comment
  // (drives CommentItem's scrollIntoView/highlight in whichever panel holds
  // it), open that side's panel if closed, and show the comment's drawing in
  // that pane (or clear it for drawing-less comments).
  const handleMarkerClick = React.useCallback(
    (side: 'a' | 'b', marker: ScrubberMarker) => {
      transport.seekTo(marker.tc + (side === 'a' ? timingA.offset : timingB.offset))
      // CRITICAL: toggle() (not setIsPlaying) — only toggle() updates the
      // transport's internal playingRef; setIsPlaying is the raw state setter.
      if (transport.isPlaying) transport.toggle()
      setFocusedCommentId(marker.id)
      if (side === 'a') setPanelAOpen(true)
      else setPanelBOpen(true)
      const comment = (side === 'a' ? sideA : sideB).comments.find((c) => c.id === marker.id)
      showAnnotationFor(side, comment?.annotation?.drawing_data ?? null)
    },
    [transport, timingA.offset, timingB.offset, setFocusedCommentId, setPanelAOpen, setPanelBOpen, sideA, sideB, showAnnotationFor],
  )

  // Per-side reply adapters — mirror page.tsx's handleSubmitReply (createComment
  // with only body + parentId, no timecode) so CommentPanel's inline reply box
  // renders (it's gated on onSubmitReply being defined).
  const handleReplyA = React.useCallback(
    async (parentId: string, body: string) => {
      if (share) return sideA.createShareComment({ body, parent_id: parentId })
      await sideA.createComment(body, undefined, undefined, undefined, parentId)
    },
    [sideA, share],
  )
  const handleReplyB = React.useCallback(
    async (parentId: string, body: string) => {
      if (share) return sideB.createShareComment({ body, parent_id: parentId })
      await sideB.createComment(body, undefined, undefined, undefined, parentId)
    },
    [sideB, share],
  )

  // Version switch (either pane): offA/offB were calibrated for the OLD pair —
  // they no longer describe the new one, so drop them rather than silently
  // misapplying a stale sync offset to the new pair (#182). The switched
  // pane's shown drawing is likewise stale — it was frame-anchored to a
  // comment on the OLD version and must not hang over the new one (#181).
  //
  // focusedCommentId is global rather than per-pane, and the comment list and
  // progress bar both highlight from it. Clearing it on any switch would
  // unfocus a comment the reviewer opened on the OTHER pane, which did not
  // change — so only clear it when the drawing being dropped is the focused
  // one, which lastAnnotationSide tells us.
  const handleSwitchLeft = React.useCallback(
    (v: AssetVersion) => {
      writeParams((p) => { p.set('compare', v.id); p.delete('offA'); p.delete('offB') })
      setAnnotationA(null)
      if (lastAnnotationSide === 'a') {
        setLastAnnotationSide(null)
        setFocusedCommentId(null)
      }
    },
    [writeParams, lastAnnotationSide, setFocusedCommentId],
  )
  const handleSwitchRight = React.useCallback(
    (v: AssetVersion) => {
      // The right pane's version now goes in the URL alongside its offsets
      // (#299), so a reload restores the same pair. The store is still
      // written so the page underneath follows, but the URL is the record.
      // Batched: the store write is synchronous and router.replace is
      // deferred, so updating them separately renders the NEW version with
      // the OLD offset still applied for a commit or two.
      React.startTransition(() => {
        writeParams((p) => { p.set('compareRight', v.id); p.delete('offA'); p.delete('offB') })
        setCurrentVersion(v)
        setAnnotationB(null)
        if (lastAnnotationSide === 'b') {
          setLastAnnotationSide(null)
          setFocusedCommentId(null)
        }
      })
    },
    [writeParams, setCurrentVersion, lastAnnotationSide, setFocusedCommentId],
  )

  // Shared zoom/pan for image modes
  const transform = useSharedTransform()

  // ESC closes; space toggles play (video). Ignore keys typed into comment
  // inputs — same guard idiom as the page's global keydown handler.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (e.key === 'Escape') onClose()
      if (e.key === ' ' && isVideo) { e.preventDefault(); transport.toggle() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, isVideo, transport])

  if (!left) return null

  const badgeA = `v${left.version_number}`
  const badgeB = `v${right.version_number}`

  // Defined once and rendered in BOTH branches: video needs it between the
  // stage and the scrubber, images have no scrubber to sit above. Two copies
  // of this markup would drift.
  /* ─── Control row ─────────────────────────────────────────────
  A NORMAL-FLOW sibling of the stage, directly above the
  scrubber — not absolutely positioned inside it. All three of
  these used to float over the video at `bottom-4`, where a
  zoomed-in pane painted straight over them and, with nothing
  clipping the overflow, could intercept their clicks. They also
  sat low enough to collide with the scrubber's own bar. Here
  they cannot be reached by any amount of zoom.

  Three equal tracks, so the zoom cluster is centred on the STAGE
  as a whole rather than on the space the toggles leave — and, in
  wipe, independently of wherever the divider currently sits. */
  const controlRow = (
    <div
      data-testid="compare-control-row"
      className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-t border-border px-3 py-1.5"
    >
      <div className="flex justify-start">
        {commentsShown && <button
          type="button"
          aria-label="Toggle left comments"
          title={`Comments on ${badgeA}`}
          onClick={() => setPanelAOpen((p) => !p)}
          className={cn(
            'flex h-8 w-8 items-center justify-center rounded-md border border-border text-sky-400 hover:bg-bg-hover',
            panelAOpen && 'bg-bg-hover',
          )}
        >
          <MessageSquare className="h-4 w-4" />
        </button>}
      </div>
      <CompareZoomControls
        zoomPct={transform.zoomPct}
        isFit={transform.isFit}
        setZoom={transform.setZoom}
        fit={transform.fit}
      />
      <div className="flex justify-end">
        {commentsShown && <button
          type="button"
          aria-label="Toggle right comments"
          title={`Comments on ${badgeB}`}
          onClick={() => setPanelBOpen((p) => !p)}
          className={cn(
            'flex h-8 w-8 items-center justify-center rounded-md border border-border text-emerald-400 hover:bg-bg-hover',
            panelBOpen && 'bg-bg-hover',
          )}
        >
          <MessageSquare className="h-4 w-4" />
        </button>}
      </div>
    </div>
  )

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-bg-primary">
      {/* Top bar — minimalist chrome only */}
      {/* Three equal tracks rather than flex: the toggle is centred on the
          stage itself, so it does not drift as version labels change width
          ("v2" vs "v10") or as the asset title grows. */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 border-b border-border px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <CompareVersionSelect
            testId="compare-select-a"
            versions={versions}
            value={left.id}
            excludeId={right.id}
            accentClass="text-sky-400"
            onChange={handleSwitchLeft}
          />
          <span className="min-w-0 truncate text-[13px] font-medium text-text-primary" title={asset.name}>
            {asset.name}
          </span>
        </div>
        {/* Centre track: the mode toggle, now for video as well as images —
            the wipe stage is the same clip-path either way. */}
        <div className="flex shrink-0 items-center justify-center">
          <button
            type="button"
            data-testid="compare-mode-toggle"
            aria-label={mode === 'wipe' ? 'Switch to side-by-side' : 'Switch to wipe'}
            onClick={() => writeParams((p) => p.set('mode', mode === 'wipe' ? 'sbs' : 'wipe'))}
            className="flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-[13px] text-text-secondary hover:bg-bg-hover"
          >
            {mode === 'wipe' ? <Columns2 className="h-3.5 w-3.5" /> : <FlipHorizontal2 className="h-3.5 w-3.5" />}
            {mode === 'wipe' ? 'Side-by-side' : 'Wipe'}
          </button>
        </div>
        <div className="flex min-w-0 items-center justify-end gap-3">
          <CompareVersionSelect
            testId="compare-select-b"
            versions={versions}
            value={right.id}
            excludeId={left.id}
            accentClass="text-emerald-400"
            // Top-right corner: a left-anchored menu grows off-screen.
            align="end"
            onChange={handleSwitchRight}
          />
          <button
            type="button"
            aria-label="Close compare"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-md text-text-tertiary hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Stage + side panels */}
      <div className="flex min-h-0 flex-1">
        {/* Left comment panel */}
        <aside className={cn('shrink-0 border-r border-border transition-all', panelAOpen ? 'w-80' : 'w-0 overflow-hidden')}>
          {panelAOpen && (
            <div className="flex h-full flex-col">
              <CommentPanel
                comments={sideA.comments}
                currentUserId={share ? undefined : user?.id}
                onResolve={async (id) => { if (!share) await sideA.resolveComment(id) }}
                onDelete={async (id) => { if (!share) await sideA.deleteComment(id) }}
                onAddReaction={async (id, e) => { if (!share) await sideA.addReaction(id, e) }}
                onRemoveReaction={async (id, e) => { if (!share) await sideA.removeReaction(id, e) }}
                onReply={() => {}}
                onSubmitReply={handleReplyA}
                onSeekToTimecode={(tc, pause) => {
                  transport.seekTo(tc + timingA.offset)
                  // Normal-player parity: comment clicks pass pause=true.
                  if (pause && transport.isPlaying) transport.toggle()
                }}
                onShowAnnotation={(d) => showAnnotationFor('a', d)}
              />
              {canComment && (
              <CommentInput
                assetId={asset.id}
                projectId={asset.project_id}
                assetType={asset.asset_type}
                hideVisibility={Boolean(share)}
                playheadTimeOverride={isVideo ? localTime(transport.t, timingA) : undefined}
                disableAnnotations={!canAuthor}
                annotationActive={drawingSide === 'a'}
                onToggleAnnotation={() => toggleDrawing('a')}
                onPauseVideo={() => { if (transport.isPlaying) transport.toggle() }}
                onSubmit={async (
                  body: string,
                  // Pane-local already (via playheadTimeOverride); undefined when
                  // the user detaches the timecode toggle — pass straight through.
                  timecodeStart?: number,
                  timecodeEnd?: number,
                  annotationData?: Record<string, unknown>,
                  parentId?: string,
                  visibility?: string,
                  mentionUserIds?: string[],
                ) => {
                  if (share) {
                    await sideA.createShareComment({
                      body,
                      timecode_start: timecodeStart,
                      timecode_end: timecodeEnd,
                      annotation: annotationData ? { drawing_data: annotationData } : undefined,
                    })
                    return
                  }
                  await sideA.createComment(
                    body,
                    timecodeStart,
                    timecodeEnd,
                    annotationData,
                    parentId,
                    visibility,
                    mentionUserIds,
                  )
                }}
              />
              )}
            </div>
          )}
        </aside>

        {/* Stage + control row */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          {isVideo ? (
            <>
              {/* ONE pair of <video> elements for both layouts. They used to
                  be two mutually-exclusive JSX subtrees, so switching mode
                  unmounted the elements: the replacements got no HLS and no
                  src (use-video-player's attach effect is keyed on `src`, not
                  on element identity) and playback position, which lives on
                  the DOM node, went with them. */}
              <CompareVideoStage
                mode={mode}
                transform={transform}
                videoRefA={transport.playerA.videoRef}
                videoRefB={transport.playerB.videoRef}
                badgeA={badgeA}
                badgeB={badgeB}
                audioSide={audioSide}
                onAudioSideChange={setAudioSide}
                errA={paneErrorA}
                errB={paneErrorB}
                paneOverlayA={
                  <>
                    <AnnotationOverlay key={`a-${focusedCommentId ?? 'none'}`} annotation={annotationA} />
                    {drawingSide === 'a' && <AnnotationCanvas />}
                  </>
                }
                paneOverlayB={
                  <>
                    <AnnotationOverlay key={`b-${focusedCommentId ?? 'none'}`} annotation={annotationB} />
                    {drawingSide === 'b' && <AnnotationCanvas />}
                  </>
                }
              />
              {controlRow}
              <CompareScrubber
                t={transport.t}
                total={transport.total}
                isPlaying={transport.isPlaying}
                fps={fps}
                onToggle={transport.toggle}
                onSeek={transport.seekTo}
                markersA={markersA}
                markersB={markersB}
                timingA={timingA}
                timingB={timingB}
                onMarkerClick={handleMarkerClick}
                labelA={badgeA}
                labelB={badgeB}
                onOffsetChange={(side, value) =>
                  writeParams((p) => p.set(side === 'a' ? 'offA' : 'offB', String(value)))
                }
                onResetOffsets={() =>
                  writeParams((p) => { p.delete('offA'); p.delete('offB') })
                }
              />
            </>
          ) : mode === 'wipe' ? (
            urlA && urlB ? (
              <WipeViewer
                urlA={urlA}
                urlB={urlB}
                badgeA={badgeA}
                badgeB={badgeB}
                transform={transform}
                overlaySide={lastAnnotationSide}
                overlay={
                  // Most recently activated side's drawing. WipeViewer clips it
                  // (via overlaySide) to that version's visible half — a v1 marker
                  // shows only left of the divider, a v2 marker only right — so it
                  // never bleeds onto the other version.
                  <AnnotationOverlay
                    key={`${lastAnnotationSide ?? 'none'}-${focusedCommentId ?? 'none'}`}
                    annotation={lastAnnotationSide === 'a' ? annotationA : lastAnnotationSide === 'b' ? annotationB : null}
                  />
                }
              />
            ) : null
          ) : (
            <CompareImageStage
              urlA={urlA}
              urlB={urlB}
              badgeA={badgeA}
              badgeB={badgeB}
              transform={transform}
              imgARef={imgARef}
              imgBRef={imgBRef}
              paneOverlayA={
                <>
                  <AnnotationOverlay key={`a-${focusedCommentId ?? 'none'}`} annotation={annotationA} />
                  {drawingSide === 'a' && <AnnotationCanvas />}
                </>
              }
              paneOverlayB={
                <>
                  <AnnotationOverlay key={`b-${focusedCommentId ?? 'none'}`} annotation={annotationB} />
                  {drawingSide === 'b' && <AnnotationCanvas />}
                </>
              }
            />
          )}
          {!isVideo && controlRow}

        </div>

        {/* Right comment panel */}
        <aside className={cn('shrink-0 border-l border-border transition-all', panelBOpen ? 'w-80' : 'w-0 overflow-hidden')}>
          {panelBOpen && (
            <div className="flex h-full flex-col">
              <CommentPanel
                comments={sideB.comments}
                currentUserId={share ? undefined : user?.id}
                onResolve={async (id) => { if (!share) await sideB.resolveComment(id) }}
                onDelete={async (id) => { if (!share) await sideB.deleteComment(id) }}
                onAddReaction={async (id, e) => { if (!share) await sideB.addReaction(id, e) }}
                onRemoveReaction={async (id, e) => { if (!share) await sideB.removeReaction(id, e) }}
                onReply={() => {}}
                onSubmitReply={handleReplyB}
                onSeekToTimecode={(tc, pause) => {
                  transport.seekTo(tc + timingB.offset)
                  if (pause && transport.isPlaying) transport.toggle()
                }}
                onShowAnnotation={(d) => showAnnotationFor('b', d)}
              />
              {canComment && (
              <CommentInput
                assetId={asset.id}
                projectId={asset.project_id}
                assetType={asset.asset_type}
                hideVisibility={Boolean(share)}
                playheadTimeOverride={isVideo ? localTime(transport.t, timingB) : undefined}
                disableAnnotations={!canAuthor}
                annotationActive={drawingSide === 'b'}
                onToggleAnnotation={() => toggleDrawing('b')}
                onPauseVideo={() => { if (transport.isPlaying) transport.toggle() }}
                onSubmit={async (
                  body: string,
                  // Pane-local already (via playheadTimeOverride); undefined when
                  // the user detaches the timecode toggle — pass straight through.
                  timecodeStart?: number,
                  timecodeEnd?: number,
                  annotationData?: Record<string, unknown>,
                  parentId?: string,
                  visibility?: string,
                  mentionUserIds?: string[],
                ) => {
                  if (share) {
                    await sideB.createShareComment({
                      body,
                      timecode_start: timecodeStart,
                      timecode_end: timecodeEnd,
                      annotation: annotationData ? { drawing_data: annotationData } : undefined,
                    })
                    return
                  }
                  await sideB.createComment(
                    body,
                    timecodeStart,
                    timecodeEnd,
                    annotationData,
                    parentId,
                    visibility,
                    mentionUserIds,
                  )
                }}
              />
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
