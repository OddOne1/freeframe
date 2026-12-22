'use client'

/**
 * One saved clip, opened: the player with its in and out points, the words,
 * and the download. The team and a client see the same dialog; what a client
 * trims lives in this component's state and in the file they download,
 * nowhere else.
 */
import * as React from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Download, Pause, Play, RotateCcw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError } from '@/lib/api'
import { triggerBrowserDownload } from '@/lib/download'
import type { BaseClip, Cut, CutAspect, CutRequest } from '@/lib/library-api'
import { formatClipTime, moveEdge, type InOut } from '@/lib/snippet-timing'
import { cn, resolveApiMediaUrl } from '@/lib/utils'

export const DIALOG_CLASS =
  'fixed left-1/2 top-1/2 z-50 w-[calc(100%-32px)] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-bg-secondary p-5 shadow-xl max-h-[92dvh] overflow-y-auto focus:outline-none'
export const OVERLAY_CLASS = 'fixed inset-0 z-50 bg-black/60 backdrop-blur-sm'
export const CLOSE_CLASS =
  'absolute right-4 top-4 rounded text-text-tertiary hover:text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50'

export const errorText = (err: unknown) =>
  err instanceof ApiError ? err.detail : 'Something went wrong. Please try again.'

const POLL_MS = 1500
/** Half of the 12 px handle in globals.css (.library-trim). */
const HANDLE_HALF_PX = 6
const ASPECTS: { value: CutAspect; label: string }[] = [
  { value: 'original', label: 'Original shape' },
  { value: '9:16', label: 'Vertical 9:16' },
  { value: '16:9', label: 'Landscape 16:9' },
]

export interface CutSource {
  start: (body: CutRequest) => Promise<Cut>
  poll: (id: string) => Promise<Cut>
}

export function ClipDialog({
  clip,
  onClose,
  canDownload,
  canTrim,
  cuts,
  children,
  onRange,
}: {
  clip: BaseClip
  onClose: () => void
  canDownload: boolean
  canTrim: boolean
  cuts: CutSource
  /** The team's own controls, under the shared ones. */
  children?: React.ReactNode
  onRange?: (range: InOut) => void
}) {
  const saved = React.useMemo(() => ({ start_ms: clip.in_ms, end_ms: clip.out_ms }), [clip.in_ms, clip.out_ms])
  const [range, setRange] = React.useState<InOut>(saved)
  React.useEffect(() => setRange(saved), [saved])
  React.useEffect(() => onRange?.(range), [range, onRange])

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className={OVERLAY_CLASS} />
        <Dialog.Content
          aria-describedby={undefined}
          className={cn(DIALOG_CLASS, 'max-w-4xl')}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <Dialog.Close className={CLOSE_CLASS} aria-label="Close">
            <X className="h-4 w-4" />
          </Dialog.Close>
          <Dialog.Title className="pr-8 text-base font-semibold text-text-primary">{clip.title}</Dialog.Title>
          <p className="mt-0.5 min-h-5 text-sm text-text-secondary">
            {Array.from(new Set([clip.speaker, ...clip.lists.map((l) => l.name)])).filter(Boolean).join(' · ')}
          </p>
          <div className="mt-4 grid gap-5 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div className="min-w-0 space-y-3">
              <TrimPlayer clip={clip} range={range} onRange={setRange} canTrim={canTrim} original={saved} />
              {canDownload && <DownloadRow range={range} cuts={cuts} />}
            </div>
            <div className="min-w-0 space-y-4">
              {clip.transcript && (
                <section aria-label="Transcript">
                  <h3 className="mb-1.5 text-2xs font-semibold uppercase tracking-wider text-text-tertiary">
                    What is said
                  </h3>
                  <p className="max-h-60 overflow-y-auto text-sm leading-relaxed text-text-primary">{clip.transcript}</p>
                </section>
              )}
              {clip.topics.length > 0 && (
                <p className="flex flex-wrap gap-1.5">
                  {clip.topics.map((t) => (
                    <span key={t} className="rounded-full border border-border px-2 py-0.5 text-xs text-text-secondary">
                      {t}
                    </span>
                  ))}
                </p>
              )}
              {children}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function TrimPlayer({
  clip,
  range,
  onRange,
  canTrim,
  original,
}: {
  clip: BaseClip
  range: InOut
  onRange: (r: InOut) => void
  canTrim: boolean
  original: InOut
}) {
  const video = React.useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = React.useState(false)
  const [now, setNow] = React.useState(range.start_ms)
  const [failed, setFailed] = React.useState(false)
  // The first URL is kept: every reload of the list signs a new one, and a
  // changed src would restart the video under the viewer.
  const kept = React.useRef<string>()
  kept.current ??= resolveApiMediaUrl(clip.stream_url) ?? undefined
  const src = kept.current

  const seek = (ms: number) => {
    if (video.current) video.current.currentTime = ms / 1000
    setNow(ms)
  }
  const toggle = () => {
    const v = video.current
    if (!v) return
    if (!v.paused) return v.pause()
    if (now < range.start_ms || now >= range.end_ms - 50) seek(range.start_ms)
    void v.play().catch(() => setPlaying(false))
  }
  // The browser reports time about four times a second, too coarse to stop on
  // the out point, so while playing it is read every frame.
  React.useEffect(() => {
    if (!playing) return
    let frame = 0
    const tick = () => {
      const v = video.current
      if (v) {
        const ms = v.currentTime * 1000
        setNow(ms)
        if (ms >= range.end_ms) v.pause()
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, range.end_ms])

  const move = (edge: 'in' | 'out', ms: number) => {
    video.current?.pause()
    const next = moveEdge(range, edge, ms, clip.length_ms)
    onRange(next)
    seek(edge === 'in' ? next.start_ms : next.end_ms)
  }
  // A handle is 12 px wide and stays inside the bar, so its middle travels
  // from 6 px to 6 px before the end. Everything else follows the same line.
  const share = (ms: number) => Math.min(1, Math.max(0, ms / clip.length_ms))
  const at = (ms: number) => `calc(${HANDLE_HALF_PX}px + ${share(ms)} * (100% - ${2 * HANDLE_HALF_PX}px))`

  return (
    <div className="space-y-2.5">
      <div className="relative overflow-hidden rounded-lg bg-black">
        <video
          ref={video}
          src={src}
          poster={resolveApiMediaUrl(clip.thumbnail_url) ?? undefined}
          playsInline
          preload="metadata"
          className="mx-auto aspect-video max-h-[52dvh] w-full"
          onClick={toggle}
          onLoadedMetadata={() => seek(range.start_ms)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onError={() => setFailed(true)}
        />
        {!src && (
          <p className="absolute inset-0 flex items-center justify-center p-4 text-sm text-white">
            There is no video yet.
          </p>
        )}
        {failed && (
          <p role="alert" className="absolute inset-0 flex items-center justify-center bg-black/70 p-4 text-sm text-white">
            This clip could not be loaded. Close it and open it again.
          </p>
        )}
      </div>
      <div className="flex items-center gap-3">
        <Button type="button" size="sm" variant="secondary" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </Button>
        <div
          className="relative h-8 min-w-0 flex-1 cursor-pointer"
          data-testid="trim-bar"
          onClick={(e) => {
            if (e.target instanceof HTMLInputElement) return // a trim handle
            const box = e.currentTarget.getBoundingClientRect()
            seek(share(((e.clientX - box.left - HANDLE_HALF_PX) / (box.width - 2 * HANDLE_HALF_PX)) * clip.length_ms) * clip.length_ms)
          }}
        >
          <div className="absolute inset-x-0 top-3 h-2 rounded-full bg-bg-tertiary" />
          <div
            className="absolute top-3 h-2 rounded-full bg-accent"
            style={{ left: at(range.start_ms), right: `calc(100% - (${at(range.end_ms)}))` }}
          />
          <div className="absolute top-1.5 h-5 w-0.5 -translate-x-1/2 bg-text-primary" style={{ left: at(now) }} />
          {canTrim &&
            (['in', 'out'] as const).map((edge) => (
              <input
                key={edge}
                type="range"
                min={0}
                max={clip.length_ms}
                step={100}
                value={edge === 'in' ? range.start_ms : range.end_ms}
                onChange={(e) => move(edge, Number(e.target.value))}
                aria-label={edge === 'in' ? 'Start of the clip' : 'End of the clip'}
                aria-valuetext={formatClipTime(edge === 'in' ? range.start_ms : range.end_ms)}
                className="library-trim absolute inset-0 h-8 w-full"
              />
            ))}
        </div>
        <span className="shrink-0 text-xs tabular-nums text-text-secondary">
          {((range.end_ms - range.start_ms) / 1000).toFixed(1)} s
        </span>
      </div>
      {canTrim && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Button type="button" size="sm" variant="ghost" onClick={() => move('in', now)}>
            Start here
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => move('out', now)}>
            End here
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={range.start_ms === original.start_ms && range.end_ms === original.end_ms}
            onClick={() => {
              onRange(original)
              seek(original.start_ms)
            }}
          >
            <RotateCcw className="h-3.5 w-3.5" /> Reset
          </Button>
        </div>
      )}
    </div>
  )
}

function DownloadRow({ range, cuts }: { range: InOut; cuts: CutSource }) {
  const [aspect, setAspect] = React.useState<CutAspect>('original')
  const [cut, setCut] = React.useState<Cut | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const run = React.useRef(0)
  // Closing the dialog ends the polling.
  React.useEffect(() => () => void (run.current += 1), [])

  async function start() {
    const mine = ++run.current
    setError(null)
    setCut({ id: null, status: 'queued', progress: 0, download_url: null, error: null })
    try {
      let job = await cuts.start({
        start_ms: Math.round(range.start_ms),
        end_ms: Math.round(range.end_ms),
        aspect,
      })
      while (job.id && (job.status === 'queued' || job.status === 'running')) {
        if (mine !== run.current) return
        setCut(job)
        await new Promise((r) => setTimeout(r, POLL_MS))
        if (mine !== run.current) return
        job = await cuts.poll(job.id)
      }
      if (mine !== run.current) return
      setCut(null)
      if (job.status === 'done' && job.download_url) triggerBrowserDownload(job.download_url)
      else setError(job.error ?? 'The download failed. Try again.')
    } catch (err) {
      if (mine !== run.current) return
      setCut(null)
      setError(errorText(err))
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Shape"
          value={aspect}
          onChange={(e) => setAspect(e.target.value as CutAspect)}
          className="h-8 hover-none:h-11 rounded-md border border-border bg-bg-secondary px-2 text-sm text-text-primary focus:outline-none focus:ring-1 focus:ring-border-focus"
        >
          {ASPECTS.map((a) => (
            <option key={a.value} value={a.value}>
              {a.label}
            </option>
          ))}
        </select>
        <Button type="button" size="sm" onClick={start} loading={cut !== null}>
          {cut === null && <Download className="h-3.5 w-3.5" />}
          {cut === null ? 'Download' : cut.progress > 0 ? `Preparing ${Math.round(cut.progress * 100)}%` : 'Preparing'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-status-error">
          {error}
        </p>
      )}
    </div>
  )
}
