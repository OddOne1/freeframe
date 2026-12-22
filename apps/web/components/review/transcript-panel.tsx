'use client'

import * as React from 'react'
import { Loader2, FileText, AlertCircle } from 'lucide-react'
import * as Switch from '@radix-ui/react-switch'
import { cn, formatTime, languageLabel } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { VoiceName } from '@/components/review/voice-name'
import type { TranscriptResponse } from '@/types'

interface TranscriptPanelProps {
  transcript: TranscriptResponse | undefined
  isLoading: boolean
  /** Current playhead position, used to highlight the active line. */
  currentTime: number
  /** Seek the player. Same seekTo the comment deep-link already uses. */
  onSeek: (seconds: number) => void
  /** §127 — flip the per-file toggle. Omitted where the viewer cannot edit. */
  onToggle?: (enabled: boolean) => void
  toggleBusy?: boolean
  /** Name a voice for the whole file. Omitted where the viewer cannot edit. */
  onNameVoice?: (voice: number, name: string | null) => Promise<void>
  /** Add speakers to a transcript that has none yet. Omitted likewise. */
  onRecogniseSpeakers?: () => Promise<void>
}

/**
 * The per-file switch (§127).
 *
 * Deliberately reads as "should this file be transcribed", not "transcribe
 * now": turning it on for something already transcribed does nothing, and
 * turning it off mid-run stops that run. The label says which of those is
 * about to happen, because "off" means two quite different things depending
 * on whether work is in flight.
 */
function TranscriptionToggle({
  enabled,
  running,
  busy,
  onToggle,
}: {
  enabled: boolean
  running: boolean
  busy?: boolean
  onToggle: (enabled: boolean) => void
}) {
  return (
    <div
      data-testid="transcript-toggle-row"
      // §228c item 4 — the phone rule in globals.css slims this block and
      // drops the border between it and the language line below, so the
      // two read as one header rather than two bands.
      className="viewer-transcript-head viewer-transcript-head-first flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 py-2"
    >
      <div className="min-w-0">
        <p className="text-xs font-medium text-text-primary">Transcription</p>
        <p className="text-2xs text-text-tertiary">
          {enabled
            ? running
              ? 'Running — turning this off stops it'
              : 'On for this file'
            : 'Off for this file'}
        </p>
      </div>
      {/*
        Radix, like every other toggle here (appearance-popover's ToggleRow
        is the same markup). The hand-rolled version this replaces put the
        thumb at translate-x-4 when on — 16px, against the 18px a 20x36
        track needs to mirror its own 2px off-state inset — so the thumb sat
        2px short of the right edge and the two states looked unequal.
        Radix also supplies role/aria-checked, so only the label is ours.
      */}
      <Switch.Root
        checked={enabled}
        onCheckedChange={onToggle}
        disabled={busy}
        aria-label="Transcribe this file"
        className={cn(
          // §228 — `tap-target-44` (§227b): a 44px hit area around the
          // 20x36 switch without changing a pixel of the switch itself,
          // which is coloured and sits in a tight header row. The phone
          // viewer makes this tab one of three panes you can land on.
          'tap-target-44 relative h-5 w-9 shrink-0 rounded-full transition-colors outline-none disabled:opacity-50',
          enabled ? 'bg-accent' : 'bg-bg-tertiary',
        )}
      >
        <Switch.Thumb
          className={cn(
            'block h-4 w-4 rounded-full bg-white transition-transform',
            enabled ? 'translate-x-[18px]' : 'translate-x-[2px]',
          )}
        />
      </Switch.Root>
    </div>
  )
}

export function TranscriptPanel({
  transcript,
  isLoading,
  currentTime,
  onSeek,
  onToggle,
  toggleBusy,
  onNameVoice,
  onRecogniseSpeakers,
}: TranscriptPanelProps) {
  const [recogniseBusy, setRecogniseBusy] = React.useState(false)
  const [recogniseError, setRecogniseError] = React.useState<string | null>(null)
  const status = transcript?.transcription_status
  const enabled = transcript?.transcription_enabled ?? true
  const running = status === 'processing'
  const header =
    onToggle && transcript ? (
      <TranscriptionToggle
        enabled={enabled}
        running={running}
        busy={toggleBusy}
        onToggle={onToggle}
      />
    ) : null

  if (isLoading && !transcript) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <Loader2 className="h-4 w-4 animate-spin text-text-tertiary" />
      </div>
    )
  }

  // §127 — off, and nothing to show. Previously this fell into the
  // "Transcribing…" branch below via not_started, which claimed work was
  // happening when none was and none would be.
  // A transcript being made again, or whose re-run failed, is still shown.
  const hasText = (transcript?.segments?.length ?? 0) > 0

  if (!enabled && status !== 'ready' && !hasText) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        {header}
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <FileText className="h-5 w-5 text-text-tertiary" />
          <p className="text-sm font-medium text-text-primary">
            Transcription is off
          </p>
          <p className="text-xs text-text-tertiary max-w-[240px]">
            Turn it on to transcribe this file.
          </p>
        </div>
      </div>
    )
  }

  if ((status === 'processing' || status === 'not_started') && !hasText) {
    const pct = transcript?.transcription_progress ?? 0
    return (
      <div className="flex-1 flex flex-col min-h-0">
        {header}
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <Loader2 className="h-5 w-5 animate-spin text-text-tertiary" />
          <p className="text-sm font-medium text-text-primary">Transcribing…</p>
          <div
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Transcription progress"
            className="h-1 w-[200px] overflow-hidden rounded-full bg-bg-tertiary"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-500"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="text-xs text-text-tertiary max-w-[240px]">
            {/* The flat start is real and expected: the model load and the
                VAD pre-filter both finish before the first segment exists,
                so 0% here is "not there yet", not "stuck". Saying so is
                cheaper than someone reloading to check. */}
            {pct > 0
              ? `${pct}% — this runs in the background and appears here on its own.`
              : 'Preparing the audio. This can sit at 0% for a while before it starts moving.'}
          </p>
        </div>
      </div>
    )
  }

  if (status === 'failed' && !hasText) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        {header}
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
        <AlertCircle className="h-5 w-5 text-text-tertiary" />
        <p className="text-sm font-medium text-text-primary">
          Transcription failed
        </p>
        <p className="text-xs text-text-tertiary max-w-[240px]">
          The asset itself is unaffected and still plays normally.
        </p>
        </div>
      </div>
    )
  }

  const segments = transcript?.segments ?? []

  if (segments.length === 0) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        {header}
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
        <FileText className="h-5 w-5 text-text-tertiary" />
        <p className="text-sm font-medium text-text-primary">No speech found</p>
        <p className="text-xs text-text-tertiary max-w-[240px]">
          Nothing recognizable was detected in this file&apos;s audio.
        </p>
        </div>
      </div>
    )
  }

  const voices = new Map((transcript?.voices ?? []).map((v) => [v.voice, v]))

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {header}
      {running && (
        <p className="viewer-transcript-head shrink-0 border-b border-border/60 px-4 py-2 text-xs text-text-tertiary">
          Updating this transcript… {transcript?.transcription_progress ?? 0}%
        </p>
      )}
      {onRecogniseSpeakers && transcript?.can_recognise_speakers && (
        <div className="viewer-transcript-head flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 py-2">
          <p className="min-w-0 text-xs text-text-tertiary" role={recogniseError ? 'alert' : undefined}>
            {recogniseError ?? 'No speakers yet. Finding them runs the transcription again.'}
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="shrink-0"
            disabled={recogniseBusy}
            onClick={async () => {
              setRecogniseBusy(true)
              setRecogniseError(null)
              try {
                await onRecogniseSpeakers()
              } catch (e) {
                setRecogniseError(e instanceof Error && e.message ? e.message : 'Could not start.')
              } finally {
                setRecogniseBusy(false)
              }
            }}
          >
            Find speakers
          </Button>
        </div>
      )}
      {transcript?.language && (
        <div
          data-testid="transcript-language-row"
          className="viewer-transcript-head px-4 py-2 border-b border-border/60 shrink-0"
        >
          <span className="text-xs text-text-tertiary">
            Detected: {languageLabel(transcript.language)}
          </span>
        </div>
      )}

      <div
        data-testid="transcript-list"
        className="viewer-transcript-list flex-1 overflow-y-auto px-2 py-2"
      >
        {segments.map((seg, i) => {
          const isActive = currentTime >= seg.start && currentTime < seg.end
          const speaker = seg.speaker ?? null
          // Named once, where the speaker changes, like a script.
          const isNewSpeaker = speaker !== null && speaker !== (segments[i - 1]?.speaker ?? null)
          const voice = seg.voice != null ? voices.get(seg.voice) : undefined
          return (
            <React.Fragment key={seg.id}>
              {isNewSpeaker && (
                <VoiceName
                  voice={voice ?? { voice: -1, name: speaker, label: speaker }}
                  knownSpeakers={transcript?.known_speakers ?? []}
                  onName={voice ? onNameVoice : undefined}
                />
              )}
              <button
                data-testid="transcript-row"
                data-active={isActive ? 'true' : 'false'}
                onClick={() => onSeek(seg.start)}
                className={cn(
                  // A transcript segment is a seek target; on a phone it has
                  // to be one a finger can hit.
                  //
                  // §228c item 4 — `viewer-transcript-row` is the hook the
                  // phone rule in globals.css takes this from 44px to 36.
                  // The class stays on the element at every width; the rule
                  // that reads it is inside `max-width: 767px`, so the
                  // drawer at `md`+ is pixel-identical.
                  'viewer-transcript-row flex w-full gap-2.5 rounded-md px-2 py-1.5 hover-none:min-h-11 text-left transition-colors',
                  isActive
                    ? 'bg-bg-hover'
                    : 'hover:bg-bg-hover/60',
                )}
              >
                <span
                  className={cn(
                    'shrink-0 pt-px font-mono text-[11px] tabular-nums',
                    isActive ? 'text-accent' : 'text-text-tertiary',
                  )}
                >
                  {formatTime(seg.start)}
                </span>
                <span
                  className={cn(
                    'text-[13px] leading-snug',
                    isActive ? 'text-text-primary' : 'text-text-secondary',
                  )}
                >
                  {seg.text}
                </span>
              </button>
            </React.Fragment>
          )
        })}
      </div>
    </div>
  )
}
