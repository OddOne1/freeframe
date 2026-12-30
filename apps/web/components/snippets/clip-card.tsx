'use client'

import * as React from 'react'
import useSWR from 'swr'
import {
  AudioLines,
  Check,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  X,
} from 'lucide-react'
import { cn, resolveApiMediaUrl, resolveStreamUrl } from '@/lib/utils'
import { errorMessage, snippetApi, snippetFetcher, snippetKeys } from '@/lib/snippet-api'
import { type InOut, formatClipTime, formatDuration, isValidClip, moveEdge } from '@/lib/snippet-timing'
import {
  type AutosaveStatus,
  type Autosaver,
  type PlayerGroup,
  type ShortcutAction,
  addTopic,
  createAutosaver,
  dominantTrack,
  inversePatch,
  isEmptyPatch,
  removeTopic,
} from '@/lib/snippet-card'
import { Button } from '@/components/ui/button'
import { useOptionalToast } from '@/components/shared/toast'
import type {
  SnippetClip,
  SnippetPatch,
  SnippetSpeaker,
  SnippetStatus,
  SnippetTrackSpeakerResponse,
  SnippetTranscript,
  SnippetTranscriptWord,
} from '@/types'
import { SaveToLibrary } from '@/components/library/save-to-library'
import { ClipExports } from './clip-exports'
import {
  ClipMedia,
  type ClipMediaHandle,
  type ClipMediaState,
  EdgeEditor,
  InOutTimeline,
  LiveTranscript,
  NoMedia,
  transcriptWindow,
} from './clip-player'
import {
  CLIP_CTL_SQ8,
  CLIP_FONT_XS,
  CLIP_ICON_3_5,
  CLIP_ICON_4,
  CLIP_TEXT_2XS,
  CLIP_TEXT_XS,
} from './clip-display'
import { EditedPill, HintTooltip, ScoreBadge, SourceBadge, StatusPill } from './snippet-ui'
import { ClipTracksControl, SpeakerSelect, useTrackSpeakerAssign } from './speaker-assign'

/** What a card edits. Saved with PATCH /snippets/{id}. */
type Draft = {
  title: string | null
  topics: string[]
  status: SnippetStatus | null
  start_ms: number
  end_ms: number
}

/** Topic chips a closed card shows before folding the rest into "+N". */
export const COLLAPSED_TOPICS = 3

const draftOf = (c: SnippetClip): Draft => ({
  title: c.title,
  topics: c.topics,
  status: c.status,
  start_ms: c.start_ms,
  end_ms: c.end_ms,
})

/** What the page drives a card with: the keyboard shortcuts and Undo. */
export interface ClipCardController {
  clipId: string
  /** True when the card did something with the shortcut. */
  run: (action: ShortcutAction) => boolean
  /** Put back what a save changed (the Undo toast). */
  undo: (inverse: SnippetPatch) => void
  /** Something is waiting to be saved or being saved. */
  busy: () => boolean
}

export interface ClipCardProps {
  /** Unique per card: the same clip can appear under several topics. */
  cardKey: string
  clip: SnippetClip
  projectId: string
  canEdit: boolean
  speakers: SnippetSpeaker[]
  activeTopics: string[]
  /** This card has the player (only one card does). */
  active: boolean
  /** This card is open with its transcript (only one is). */
  expanded: boolean
  group: PlayerGroup
  onTopic: (topic: string) => void
  onToggleExpand: (cardKey: string) => void
  onSaved: (clip: SnippetClip, sent: SnippetPatch, inverse: SnippetPatch, cardKey: string) => void
  onTracksChanged: (res: SnippetTrackSpeakerResponse) => void
  /** Not used by the card any more: "Hide source file" left its 3-dot menu
   *  (hiding a file lives in the Files tab). Still accepted so the page's
   *  wiring compiles until that is removed. */
  onHideSource?: (clip: SnippetClip) => void
  register: (cardKey: string, controller: ClipCardController) => () => void
}

/**
 * One search result, played and edited where it is.
 *
 * A "snippet" is a stored clip with a title, source, scores and a review
 * status; a "moment" is a transcript hit no clip covers (its title, source,
 * generator and status are null by contract): it plays and can be exported,
 * but nothing on it is editable.
 *
 * The <video> and its HLS instance exist only while the card is the active
 * one (see createPlayerGroup). Edits go into a local draft at once and are
 * saved 600 ms after the last change, merged into one PATCH.
 *
 * The expand button at the end of the title row (or `e`) opens the card
 * across the row with the transcript beside the player; pressing it again
 * closes it. Nothing else on the card opens it: clicking the title renames
 * the clip in place for those who may edit it, and does nothing for viewers.
 */
export const ClipCard = React.memo(function ClipCard(props: ClipCardProps) {
  const { cardKey, clip, projectId, canEdit, speakers, activeTopics, active, expanded, group, onTopic, onToggleExpand } =
    props
  const latest = React.useRef(props)
  latest.current = props
  const toast = useOptionalToast()

  const isMoment = clip.kind === 'moment'
  const editable = canEdit && !isMoment
  // Resolved exactly once, here: useVideoPlayer does not resolve. See lib/utils.ts.
  const src = clip.stream_url ? resolveStreamUrl(clip.stream_url) : null
  const poster = resolveApiMediaUrl(clip.thumbnail_url)

  // ── Draft and autosave ───────────────────────────────────────────────────
  const [draft, setDraftState] = React.useState<Draft>(() => draftOf(clip))
  const draftRef = React.useRef(draft)
  const setDraft = React.useCallback((d: Draft) => {
    draftRef.current = d
    setDraftState(d)
  }, [])
  const [saveStatus, setSaveStatus] = React.useState<AutosaveStatus>({ state: 'idle' })
  const saverRef = React.useRef<Autosaver<SnippetPatch, SnippetClip> | null>(null)
  if (!saverRef.current) {
    saverRef.current = createAutosaver<SnippetPatch, SnippetClip>({
      save: (patch) => snippetApi.patchSnippet(clip.id, patch),
      onStatus: setSaveStatus,
      onSaved: (updated, sent, inverse) => latest.current.onSaved(updated, sent, inverse, latest.current.cardKey),
    })
  }
  const saver = saverRef.current
  // Leaving the page (filters, tab, a refetch that drops the card): what is
  // still waiting is sent rather than lost.
  React.useEffect(() => () => void saver.flush(), [saver])
  // The server's copy wins whenever nothing of ours is in the air.
  React.useEffect(() => {
    if (!saver.busy()) setDraft(draftOf(clip))
  }, [clip, saver, setDraft])

  const change = React.useCallback(
    (patch: Partial<Draft>) => {
      const d = draftRef.current
      const inverse = inversePatch<Draft>(d, patch)
      if (isEmptyPatch(inverse)) return
      setDraft({ ...d, ...patch })
      saver.queue(patch as SnippetPatch, inverse as SnippetPatch)
    },
    [saver, setDraft],
  )

  const range: InOut = React.useMemo(
    () => ({ start_ms: draft.start_ms, end_ms: draft.end_ms }),
    [draft.start_ms, draft.end_ms],
  )
  const rangeRef = React.useRef(range)
  rangeRef.current = range
  const [original] = React.useState<InOut>(() => ({ start_ms: clip.start_ms, end_ms: clip.end_ms }))

  // ── Player (mounted only while active) ───────────────────────────────────
  const mediaRef = React.useRef<ClipMediaHandle>(null)
  const [media, setMedia] = React.useState<ClipMediaState | null>(null)
  const [launch, setLaunch] = React.useState<{ autoPlay: boolean; at: number | null }>({ autoPlay: true, at: null })
  const [loop, setLoop] = React.useState(false)
  const loopRef = React.useRef(loop)
  loopRef.current = loop
  React.useEffect(() => {
    if (!active) setMedia(null)
  }, [active])
  React.useEffect(() => {
    if (!active) return
    return group.register(cardKey, { pause: () => mediaRef.current?.pause() })
  }, [active, group, cardKey])
  const onPlaying = React.useCallback(() => group.playing(cardKey), [group, cardKey])

  const durationMs = media?.durationMs ?? null
  const nowMs = active ? (media?.nowMs ?? null) : null
  const playing = active && !!media?.playing
  const audioOnly = !clip.thumbnail_url || !!media?.noPicture

  const activate = React.useCallback(
    (opts: { autoPlay: boolean; at?: number | null }) => {
      if (!src) return
      setLaunch({ autoPlay: opts.autoPlay, at: opts.at ?? null })
      group.activate(cardKey)
    },
    [src, group, cardKey],
  )
  const togglePlay = React.useCallback(() => {
    if (active && mediaRef.current) mediaRef.current.togglePlay()
    else activate({ autoPlay: true })
  }, [active, activate])
  const seekTo = React.useCallback(
    (ms: number) => {
      if (active && mediaRef.current) mediaRef.current.seek(ms)
      else activate({ autoPlay: false, at: ms })
    },
    [active, activate],
  )

  /** A new range, previewed: moving the in point jumps there, moving the out
   *  point plays into it from two seconds before. */
  const applyRange = React.useCallback(
    (next: InOut, edge: 'in' | 'out' | 'both') => {
      change(next)
      if (!active || !mediaRef.current) return
      if (edge === 'out') mediaRef.current.seek(Math.max(next.start_ms, next.end_ms - 2000))
      else mediaRef.current.seek(next.start_ms)
    },
    [change, active],
  )
  const nudge = (edge: 'in' | 'out', deltaMs: number) => {
    const r = rangeRef.current
    applyRange(moveEdge(r, edge, (edge === 'in' ? r.start_ms : r.end_ms) + deltaMs, durationMs), edge)
  }

  // ── Keyboard and Undo, driven by the page ────────────────────────────────
  const runRef = React.useRef<(a: ShortcutAction) => boolean>(() => false)
  runRef.current = (a) => {
    // The title field takes every key while it is open (the page skips text
    // fields already; this holds even if a key arrives from elsewhere).
    if (editingTitleRef.current) return false
    const m = active ? mediaRef.current : null
    switch (a.type) {
      case 'toggle-play':
        if (!src) return false
        togglePlay()
        return true
      case 'toggle-expand':
        onToggleExpand(cardKey)
        return true
      case 'seek':
        if (!m) return false
        m.seek(m.nowMs() + a.deltaMs)
        return true
      case 'set-in':
      case 'set-out':
        if (!m || !editable) return false
        change(moveEdge(rangeRef.current, a.type === 'set-in' ? 'in' : 'out', m.nowMs(), durationMs))
        return true
    }
  }
  React.useEffect(
    () =>
      latest.current.register(cardKey, {
        clipId: clip.id,
        run: (a) => runRef.current(a),
        undo: (inverse) => {
          setDraft({ ...draftRef.current, ...(inverse as Partial<Draft>) })
          saver.queue(inverse, {})
          void saver.flush()
        },
        busy: () => saver.busy(),
      }),
    [cardKey, clip.id, saver, setDraft],
  )

  // ── Speakers ─────────────────────────────────────────────────────────────
  const onTracksChanged = React.useCallback(
    (res: SnippetTrackSpeakerResponse) => latest.current.onTracksChanged(res),
    [],
  )
  const assignApi = useTrackSpeakerAssign({
    projectId,
    mediaFileId: clip.media_file_id,
    fileName: clip.asset_name,
    onChanged: onTracksChanged,
  })
  const [findingTrack, setFindingTrack] = React.useState(false)
  /** A clip does not name its track: the track that speaks most of it is it. */
  async function clipTrack(): Promise<number | null> {
    setFindingTrack(true)
    try {
      const r = rangeRef.current
      const t = await snippetApi.transcript(clip.media_file_id, r.start_ms, r.end_ms)
      const track = dominantTrack(t.segments, r)
      if (track == null) toast('Could not tell which track this clip is on. Open the clip and use Tracks.', 'error')
      return track
    } catch (err) {
      toast(errorMessage(err, 'Could not read the clip’s track.'), 'error')
      return null
    } finally {
      setFindingTrack(false)
    }
  }
  const [tracksOpen, setTracksOpen] = React.useState(false)
  const [focusTrack, setFocusTrack] = React.useState<number | null>(null)

  // ── Transcript (opened cards only) ───────────────────────────────────────
  const [win, setWin] = React.useState(() => transcriptWindow(range))
  React.useEffect(() => {
    if (range.start_ms < win.from || range.end_ms > win.to) setWin(transcriptWindow(range))
  }, [range, win])
  const transcriptSWR = useSWR<SnippetTranscript>(
    expanded ? snippetKeys.transcript(clip.media_file_id, win.from, win.to) : null,
    snippetFetcher,
    { keepPreviousData: true, shouldRetryOnError: false },
  )
  const words: SnippetTranscriptWord[] = React.useMemo(
    () =>
      (transcriptSWR.data?.segments ?? []).flatMap((s) => s.words).sort((a, b) => a.start_ms - b.start_ms),
    [transcriptSWR.data],
  )

  // ── Title: edited in place ───────────────────────────────────────────────
  // Clicking the title or the pencil starts; the pencil turns into a check.
  // Enter or the check saves (and stays in the field if the save fails);
  // Escape or clicking anywhere else puts the old title back.
  const [editingTitle, setEditingTitleState] = React.useState(false)
  const editingTitleRef = React.useRef(false)
  const setEditingTitle = (on: boolean) => {
    editingTitleRef.current = on
    setEditingTitleState(on)
  }
  const [titleValue, setTitleValue] = React.useState('')
  const titleValueRef = React.useRef('')
  titleValueRef.current = titleValue
  const [titleSaving, setTitleSavingState] = React.useState(false)
  const titleSavingRef = React.useRef(false)
  const setTitleSaving = (on: boolean) => {
    titleSavingRef.current = on
    setTitleSavingState(on)
  }
  const [titleError, setTitleError] = React.useState<unknown>(null)
  /** The title's height when editing started: a two-line title keeps its room. */
  const [titleMinHeight, setTitleMinHeight] = React.useState<number | undefined>(undefined)
  /** The title as it was when editing started, for Escape and clicking away. */
  const titleBefore = React.useRef<string | null>(null)
  const titleHeadingRef = React.useRef<HTMLHeadingElement>(null)
  const titleBtnRef = React.useRef<HTMLButtonElement>(null)
  const titleInputRef = React.useRef<HTMLInputElement>(null)
  /** Finished from the keyboard or the check: focus goes back to the title.
   *  Clicking away leaves focus where the click put it. */
  const titleFocusBack = React.useRef(false)
  const wasEditing = React.useRef(false)
  React.useEffect(() => {
    if (wasEditing.current && !editingTitle && titleFocusBack.current) titleBtnRef.current?.focus()
    wasEditing.current = editingTitle
  }, [editingTitle])

  const startTitleEdit = () => {
    if (!editable || editingTitleRef.current) return
    titleBefore.current = draftRef.current.title
    setTitleValue(draftRef.current.title ?? '')
    setTitleError(null)
    setTitleMinHeight(titleHeadingRef.current?.getBoundingClientRect().height || undefined)
    setEditingTitle(true)
  }
  const endTitleEdit = (focusBack: boolean) => {
    titleFocusBack.current = focusBack
    setTitleSaving(false)
    setTitleError(null)
    setEditingTitle(false)
  }
  const cancelTitleEdit = (focusBack: boolean) => {
    if (!editingTitleRef.current || titleSavingRef.current) return
    // Only a save that failed has changed the draft; put the old title back.
    if (draftRef.current.title !== titleBefore.current) change({ title: titleBefore.current })
    endTitleEdit(focusBack)
  }
  const saveTitleEdit = async () => {
    if (!editingTitleRef.current || titleSavingRef.current) return
    const t = titleValueRef.current.trim()
    // An empty title is not saved (as before): the old one stays.
    if (!t) return cancelTitleEdit(true)
    // Nothing changed and nothing waiting to be retried.
    if (t === titleBefore.current && draftRef.current.title === t) return endTitleEdit(true)
    change({ title: t })
    setTitleSaving(true)
    setTitleError(null)
    // A save already running sends ours after it; wait for both.
    for (let i = 0; i < 5 && saver.busy() && saver.status().state !== 'error'; i++) await saver.flush()
    if (!editingTitleRef.current) return
    const s = saver.status()
    if (s.state === 'error') {
      setTitleSaving(false)
      setTitleError(s.error ?? new Error('Not saved'))
      titleInputRef.current?.focus()
      return
    }
    endTitleEdit(true)
  }

  // ── Topics: the closed card shows the first few, the rest behind "+N" ──
  const [allTopics, setAllTopics] = React.useState(false)
  const topicsFold = !expanded && draft.topics.length > COLLAPSED_TOPICS
  const shownTopics = topicsFold && !allTopics ? draft.topics.slice(0, COLLAPSED_TOPICS) : draft.topics
  const hiddenTopics = draft.topics.length - shownTopics.length

  const heading = isMoment ? 'Transcript moment' : draft.title || 'Untitled clip'
  const lengthMs = range.end_ms - range.start_ms
  const atOriginal = range.start_ms === original.start_ms && range.end_ms === original.end_ms
  const elapsedMs = nowMs != null ? Math.max(0, Math.min(lengthMs, nowMs - range.start_ms)) : null

  const iconBtn =
    'flex h-7 w-7 hover-none:h-10 hover-none:w-10 shrink-0 items-center justify-center rounded-md border transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50'

  /** Approve and reject: 32 px on the closed card (times the grid size), as tall as the export buttons beside them. */
  const reviewBtn = expanded ? iconBtn : cn(iconBtn, CLIP_CTL_SQ8)

  /** `iconOnly`: the closed card's copy at the end of the timeline, where
   *  there is no room for the word. */
  const resetButton = (className?: string, iconOnly?: boolean) => (
    <button
      type="button"
      onClick={() => applyRange(original, 'both')}
      disabled={atOriginal}
      aria-label={iconOnly ? 'Reset in and out' : undefined}
      title="Back to the in/out this clip had when the page loaded"
      className={cn(
        'h-7 hover-none:h-9 items-center gap-1 rounded px-1.5 text-xs text-text-tertiary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-tertiary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
        className ?? 'inline-flex',
      )}
    >
      <RotateCcw className={CLIP_ICON_3_5} aria-hidden />
      {!iconOnly && 'Reset'}
    </button>
  )

  // Review: the save state, then approve and reject. Wherever the export
  // buttons show, this rides at the end of their row (right-aligned), in both
  // layouts, so opening or closing the card does not remount it and focus
  // stays on a button the `e` shortcut was pressed from.
  const exportsShown = canEdit && !audioOnly
  const reviewActions = editable || exportsShown ? (
    <div className="ml-auto flex items-center gap-1.5">
      {editable && <SaveIndicator status={saveStatus} onRetry={() => void saver.flush()} />}
      {exportsShown && (
        <SaveToLibrary
          projectId={projectId}
          sourceId={clip.id}
          title={isMoment ? '' : draft.title ?? ''}
          range={range}
          disabled={!isValidClip(range, durationMs)}
          className={cn(reviewBtn, 'border-border text-text-tertiary hover:border-accent/40 hover:text-accent')}
          iconClassName={CLIP_ICON_3_5}
        />
      )}
      {editable && draft.status && (
        <>
          <button
            type="button"
            onClick={() => change({ status: draft.status === 'approved' ? 'suggested' : 'approved' })}
            aria-pressed={draft.status === 'approved'}
            aria-label={draft.status === 'approved' ? 'Undo approve' : 'Approve'}
            title={draft.status === 'approved' ? 'Undo approve' : 'Approve and move to the library'}
            className={cn(
              reviewBtn,
              draft.status === 'approved'
                ? 'border-status-success/40 bg-status-success/15 text-status-success'
                : 'border-border text-text-tertiary hover:border-status-success/40 hover:text-status-success',
            )}
          >
            <Check className={CLIP_ICON_3_5} />
          </button>
          <button
            type="button"
            onClick={() => change({ status: draft.status === 'rejected' ? 'suggested' : 'rejected' })}
            aria-pressed={draft.status === 'rejected'}
            aria-label={draft.status === 'rejected' ? 'Undo reject' : 'Reject'}
            title={draft.status === 'rejected' ? 'Undo reject' : 'Reject'}
            className={cn(
              reviewBtn,
              draft.status === 'rejected'
                ? 'border-status-error/40 bg-status-error/15 text-status-error'
                : 'border-border text-text-tertiary hover:border-status-error/40 hover:text-status-error',
            )}
          >
            <X className={CLIP_ICON_3_5} />
          </button>
        </>
      )}
    </div>
  ) : null

  // One tree for both states, only the classes change: opening a card keeps
  // its player playing and an export in progress polling.
  return (
    <article
      data-clip-key={cardKey}
      tabIndex={-1}
      aria-label={heading}
      className={cn(
        // A `clip-card` container: the closed layout follows the card's own
        // width (`clip-wide:`, tailwind.config.ts), not the window's.
        'group/card relative min-w-0 rounded-xl border bg-bg-secondary transition-[border-color,opacity,box-shadow] [container-name:clip-card] [container-type:inline-size] focus:outline-none',
        active ? 'border-accent/50' : 'border-border hover:border-border-focus/60 focus-within:border-border-focus/60',
        draft.status === 'rejected' && !expanded && 'opacity-70',
        // Opened, the card keeps today's sizes whatever the grid size
        // (clip-display.ts): only closed cards scale with it.
        expanded && 'col-span-full shadow-lg [--clip-scale:1]',
      )}
    >
      <div
        data-testid="clip-layout"
        className={cn(
          'grid min-w-0',
          expanded
            ? 'gap-3 p-3 sm:p-4 grid-cols-1 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:gap-x-5'
            : // Two columns: the portrait frame alone on the left, everything
              // else on the right (title, details, controls), sized to end
              // about where the frame does. The frame spans those three rows
              // and the flexible last one takes its extra height, so the
              // controls sit at the bottom. Below both, the timeline across
              // the whole card. A card narrower than that stacks: the frame
              // on top, the rest below it.
              // The details row is the flexible one: the quote at its end
              // fills what the frame leaves free (see ClipQuote).
              // The frame is 12.5rem times the grid size; a large frame in a
              // card too narrow for it gives way down to 42% of the card
              // (never under 12.5rem), so the text keeps a usable column.
              'gap-x-3 gap-y-2 p-3 grid-cols-1 clip-wide:grid-cols-[min(calc(12.5rem*var(--clip-scale,1)),max(12.5rem,42cqi))_minmax(0,1fr)] clip-wide:grid-rows-[auto_minmax(0,1fr)_auto_auto]',
        )}
      >
        {/* Title row: first in the card in both states. Closed, it sits right
            of the portrait frame; opened, it spans the card above the player
            and the transcript, with the toggle top right as on the closed
            card. The same element in both states, so focus on the toggle
            survives. */}
        <div
          className={cn(
            'flex min-w-0 items-start gap-1',
            expanded ? 'col-span-full' : 'row-start-2 clip-wide:col-start-2 clip-wide:row-start-1',
          )}
          data-testid="clip-header"
          data-clip-header=""
        >
          {/* The title and its pencil. While editing, every key stays in
              here (no shortcuts, Escape only cancels), and focus leaving
              for anything outside puts the old title back. */}
          <div
            className="flex min-w-0 flex-1 items-start gap-1"
            data-testid="clip-title"
            onKeyDown={(e) => {
              if (!editingTitleRef.current) return
              e.stopPropagation()
              if (e.key === 'Escape') {
                e.preventDefault()
                cancelTitleEdit(true)
              }
            }}
            onKeyUp={(e) => {
              if (editingTitleRef.current) e.stopPropagation()
            }}
            onBlur={(e) => {
              if (!editingTitleRef.current) return
              if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
              cancelTitleEdit(false)
            }}
          >
            {editingTitle ? (
              <div className="min-w-0 flex-1" style={{ minHeight: titleMinHeight }}>
                <input
                  ref={titleInputRef}
                  autoFocus
                  value={titleValue}
                  maxLength={255}
                  readOnly={titleSaving}
                  aria-busy={titleSaving || undefined}
                  aria-invalid={titleError ? true : undefined}
                  aria-describedby={titleError ? `${cardKey}-title-error` : undefined}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setTitleValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void saveTitleEdit()
                    }
                  }}
                  aria-label="Clip title"
                  // The title's own type and width, so nothing moves.
                  className={cn(
                    'block w-full min-w-0 rounded-sm border-0 bg-transparent p-0 text-sm font-semibold leading-snug text-text-primary outline-none ring-1 ring-border-focus ring-offset-2 ring-offset-bg-secondary',
                    expanded && 'sm:text-base',
                  )}
                />
                {titleError != null && (
                  <p id={`${cardKey}-title-error`} role="alert" className="mt-1.5 text-2xs text-status-error">
                    Not saved: {errorMessage(titleError, 'the server refused the title.')}
                  </p>
                )}
              </div>
            ) : (
              <h3
                ref={titleHeadingRef}
                className={cn(
                  'min-w-0 flex-1 text-sm font-semibold leading-snug',
                  expanded && 'sm:text-base',
                  isMoment ? 'text-text-secondary' : 'text-text-primary',
                )}
              >
                {editable ? (
                  <button
                    ref={titleBtnRef}
                    type="button"
                    onClick={startTitleEdit}
                    title="Rename"
                    className={cn(
                      'cursor-text rounded text-left hover:underline hover:decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                      !expanded && 'line-clamp-2',
                    )}
                  >
                    {heading}
                  </button>
                ) : (
                  <span className={cn('block', !expanded && 'line-clamp-2')}>{heading}</span>
                )}
              </h3>
            )}
            {editable && (
              // One button for both: the pencil starts, the check saves.
              <button
                type="button"
                onClick={() => (editingTitleRef.current ? void saveTitleEdit() : startTitleEdit())}
                // Keeps focus in the field: otherwise its blur (which comes
                // before the click) would read as clicking away and discard.
                onMouseDown={(e) => {
                  if (editingTitleRef.current) e.preventDefault()
                }}
                disabled={titleSaving}
                aria-label={editingTitle ? (titleSaving ? 'Saving title' : 'Save title') : 'Rename clip'}
                title={editingTitle ? 'Save (Enter)' : 'Rename'}
                data-testid="clip-title-action"
                className={cn(
                  'flex shrink-0 items-center justify-center rounded transition-opacity hover:bg-bg-hover focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-wait',
                  editingTitle
                    ? 'text-accent opacity-100'
                    : 'text-text-tertiary opacity-60 hover:text-text-primary hover:opacity-100 group-hover/card:opacity-100 hover-none:opacity-100',
                  // Closed: a 32 px target (times the grid size) whose
                  // negative margin keeps the title row as short as the title.
                  expanded
                    ? 'h-6 w-6 hover-none:h-9 hover-none:w-9'
                    : cn(CLIP_CTL_SQ8, '-my-[calc(1rem*var(--clip-scale,1)-0.625rem)]'),
                )}
              >
                {titleSaving ? (
                  <Loader2 className={cn(CLIP_ICON_3_5, 'animate-spin')} aria-hidden />
                ) : editingTitle ? (
                  <Check className={CLIP_ICON_3_5} aria-hidden />
                ) : (
                  <Pencil className={CLIP_ICON_3_5} aria-hidden />
                )}
              </button>
            )}
          </div>
          {/* Opens and closes the card, for everyone (it edits nothing; the
              title no longer does this). One element in both states, so
              focus stays on it. Opened and
              below `sm` it is a 44 px target; closed, 32 px. Either way
              negative margins keep the title row as short as the title. */}
          <button
            type="button"
            onClick={() => onToggleExpand(cardKey)}
            aria-expanded={expanded}
            aria-label={expanded ? 'Collapse clip' : 'Expand clip'}
            title={expanded ? 'Collapse' : 'Expand with the transcript'}
            data-testid="clip-expand-toggle"
            className={cn(
              'flex shrink-0 items-center justify-center rounded text-text-tertiary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
              expanded
                ? '-my-2.5 -mr-2.5 h-11 w-11 sm:m-0 sm:h-6 sm:w-6 sm:hover-none:h-9 sm:hover-none:w-9'
                : cn(
                    CLIP_CTL_SQ8,
                    '-my-[calc(1rem*var(--clip-scale,1)-0.625rem)] -mr-[calc(1rem*var(--clip-scale,1)-0.625rem)]',
                  ),
            )}
          >
            {expanded ? (
              <Minimize2 className="h-4 w-4" aria-hidden />
            ) : (
              <Maximize2 className={CLIP_ICON_4} aria-hidden />
            )}
          </button>
        </div>

        {/* Media: a portrait frame on the card (the 9:16 crop), the whole
            picture once opened. A poster until play is pressed. */}
        <div
          data-testid="clip-thumb"
          className={cn(
            'relative w-full self-start overflow-hidden rounded-lg bg-bg-tertiary',
            expanded
              ? 'aspect-video lg:col-start-1 lg:row-start-2'
              : // 12.5rem (times the grid size) wide in its column; stacked, the same size, centred.
                'row-start-1 mx-auto aspect-[9/16] max-w-[calc(12.5rem*var(--clip-scale,1))] clip-wide:col-start-1 clip-wide:row-span-3',
          )}
        >
          {active && src ? (
            <ClipMedia
              ref={mediaRef}
              src={src}
              poster={poster}
              audioOnly={!clip.thumbnail_url}
              rangeRef={rangeRef}
              loopRef={loopRef}
              startAtMs={launch.at}
              autoPlay={launch.autoPlay}
              onState={setMedia}
              onPlaying={onPlaying}
              label={`${heading}, ${clip.asset_name}`}
              fit={expanded ? 'contain' : 'cover'}
            />
          ) : (
            <button
              type="button"
              onClick={() => activate({ autoPlay: true })}
              disabled={!src}
              aria-label={`Play ${heading} from ${clip.asset_name}`}
              className="group/play absolute inset-0 h-full w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60 disabled:cursor-default"
            >
              {poster ? (
                // eslint-disable-next-line @next/next/no-img-element -- media-proxy URLs, as AssetCard does
                <img
                  src={poster}
                  alt=""
                  loading="lazy"
                  className={cn('h-full w-full', expanded ? 'object-contain' : 'object-cover')}
                />
              ) : (
                // Neutral audio tile: the play button stays centred like on video
                // cards, and the "audio" marker sits in the free top-left corner.
                <span className="block h-full w-full bg-gradient-to-br from-bg-tertiary to-bg-hover">
                  <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded bg-black/55 px-1.5 py-0.5 text-2xs font-medium text-white">
                    <AudioLines className="h-3 w-3" aria-hidden />
                    Audio
                  </span>
                </span>
              )}
              {src && (
                <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover/play:bg-black/20">
                  <span className="flex h-[calc(2.75rem*var(--clip-scale,1))] w-[calc(2.75rem*var(--clip-scale,1))] items-center justify-center rounded-full bg-black/55 text-white opacity-90 shadow-lg transition-transform group-hover/play:scale-105">
                    <Play className={cn(CLIP_ICON_4, 'translate-x-[1px]')} fill="currentColor" aria-hidden />
                  </span>
                </span>
              )}
            </button>
          )}
          {!src && <NoMedia />}
          {active && src && !expanded && (
            <button
              type="button"
              onClick={() => setLoop((v) => !v)}
              aria-pressed={loop}
              aria-label="Loop between in and out"
              title="Loop between in and out"
              className={cn(
                'absolute bottom-1.5 left-1.5 z-10 flex h-[calc(1.75rem*var(--clip-scale,1))] w-[calc(1.75rem*var(--clip-scale,1))] hover-none:h-[calc(2.25rem*var(--clip-scale,1))] hover-none:w-[calc(2.25rem*var(--clip-scale,1))] items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60',
                loop ? 'bg-accent text-white' : 'bg-black/60 text-white/80 hover:text-white',
              )}
            >
              <Repeat className={CLIP_ICON_3_5} />
            </button>
          )}
          <span className="pointer-events-none absolute bottom-1.5 right-1.5 z-10 rounded bg-black/65 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-white">
            {elapsedMs != null ? `${formatDuration(elapsedMs)} / ${formatDuration(lengthMs)}` : formatDuration(lengthMs)}
          </span>
        </div>

        {/* Who and where, the quote, topics */}
        <div
          data-testid="clip-details"
          className={cn(
            'min-w-0',
            expanded
              ? 'space-y-2 lg:col-start-1 lg:row-start-3'
              : 'flex flex-col gap-1.5 row-start-3 clip-wide:col-start-2 clip-wide:row-start-2',
          )}
        >
          {/* Speaker · file · where the clip starts. Opened, the status line
              (status, source, scores, edited) ends the same row, right-aligned;
              where the row is too narrow for both it wraps below, never over
              the speaker. */}
          <div
            data-testid="clip-speaker-row"
            className={cn(expanded && 'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1')}
          >
            <div
              data-testid="clip-who"
              className={cn('flex min-w-0 items-center gap-1 text-text-tertiary', CLIP_TEXT_XS, expanded && 'flex-[1_1_16rem]')}
            >
              {editable ? (
                <SpeakerSelect
                  value={clip.speaker?.id ?? null}
                  fallbackName={clip.speaker?.name ?? null}
                  speakers={speakers}
                  disabled={false}
                  busy={assignApi.busyTrack != null || findingTrack}
                  label={`Speaker of ${heading}: names the speaker of its track`}
                  placeholder="Unknown speaker"
                  onChange={async (id) => {
                    const track = await clipTrack()
                    if (track != null) await assignApi.assign(track, id)
                  }}
                  onAdd={async () => {
                    const track = await clipTrack()
                    if (track != null) assignApi.startAdd(track, `Track ${track + 1}`)
                  }}
                  className={cn(
                    '-ml-1.5 max-w-[55%] flex-none gap-1 border-transparent bg-transparent px-1.5 text-text-secondary hover:border-border lg:max-w-[55%]',
                    // The speaker line's text size (clip-display.ts).
                    CLIP_TEXT_XS,
                    // Closed: a 32 px target in a 24 px line.
                    expanded ? 'h-6 hover-none:h-9' : '-my-1 h-8 hover-none:h-9',
                  )}
                />
              ) : (
                <span className="max-w-[55%] truncate text-text-secondary">{clip.speaker?.name ?? 'Unknown speaker'}</span>
              )}
              <span aria-hidden>·</span>
              <span className="min-w-0 truncate" title={clip.asset_name}>
                {clip.asset_name}
              </span>
              <span aria-hidden>·</span>
              <span className="shrink-0 font-mono tabular-nums">{formatClipTime(range.start_ms)}</span>
            </div>
            {expanded && (
              <div data-testid="clip-badges" className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
                {draft.status && <StatusPill status={draft.status} />}
                {clip.source && <SourceBadge source={clip.source} generator={clip.generator} />}
                <ScoreBadge label="Q" title="Quality" score={clip.quality_score} />
                <ScoreBadge label="V" title="Viral" score={clip.viral_score} />
                {clip.user_edited && <EditedPill />}
              </div>
            )}
          </div>
          {assignApi.note && (
            <p className="-mt-1 text-2xs text-text-tertiary" role="status">
              {assignApi.note}
            </p>
          )}

          {(draft.topics.length > 0 || editable) && (
            <ul
              className={cn(
                'flex items-center',
                expanded
                  ? 'flex-wrap gap-1.5'
                  : // One row; topics past the first few wait behind "+N".
                    allTopics
                    ? 'flex-wrap gap-1'
                    : 'min-w-0 flex-nowrap gap-1',
              )}
              aria-label="Topics"
              data-testid="clip-topics"
            >
              {shownTopics.map((t) => {
                const on = activeTopics.some((a) => a.toLowerCase() === t.toLowerCase())
                return (
                  <li
                    key={t}
                    className={cn(
                      'group/chip inline-flex items-center rounded-full transition-colors',
                      expanded ? CLIP_TEXT_XS : cn('min-w-0', CLIP_TEXT_2XS),
                      on ? 'bg-accent/15 text-accent' : 'bg-bg-tertiary text-text-secondary hover:bg-bg-hover',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onTopic(t)}
                      aria-pressed={on}
                      title={on ? `Filtering by ${t}` : `Filter by ${t}`}
                      className={cn(
                        'rounded-full hover-none:py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                        // Closed, a long topic is cut short rather than pushing the row onto a second line.
                        // On touch screens 32 px tall, as the larger type made it before.
                        expanded
                          ? 'px-2.5 py-1'
                          : 'min-w-0 max-w-[calc(9rem*var(--clip-text,1))] truncate px-2 py-0.5 hover-none:min-h-8',
                      )}
                    >
                      {t}
                    </button>
                    {editable && (
                      <button
                        type="button"
                        onClick={() => change({ topics: removeTopic(draftRef.current.topics, t) })}
                        aria-label={`Remove topic ${t}`}
                        className={cn(
                          '-ml-1.5 mr-1 shrink-0 rounded-full p-0.5 opacity-0 transition-opacity hover:bg-bg-hover group-hover/chip:opacity-100 hover-none:opacity-70 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                          // Closed, a 32 px target on touch screens.
                          expanded ? 'hover-none:p-1.5' : 'hover-none:p-2.5',
                        )}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </li>
                )
              })}
              {topicsFold && (
                // One element for "+N" and "Fewer", so focus stays on it.
                <li className="shrink-0">
                  <button
                    type="button"
                    onClick={() => setAllTopics((v) => !v)}
                    aria-expanded={allTopics}
                    aria-label={allTopics ? 'Show fewer topics' : `+${hiddenTopics} more topics`}
                    title={allTopics ? 'Show fewer topics' : `Show all ${draft.topics.length} topics`}
                    data-testid="clip-topics-more"
                    className={cn(
                      'rounded-full border border-border px-2 py-0.5 hover-none:min-h-8 hover-none:py-2 font-medium tabular-nums text-text-secondary hover:border-border-focus hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                      CLIP_TEXT_2XS,
                    )}
                  >
                    {allTopics ? 'Fewer' : `+${hiddenTopics}`}
                  </button>
                </li>
              )}
              {editable && (
                <li className="shrink-0">
                  <TopicAdder
                    compact={!expanded}
                    subtle={draft.topics.length > 0}
                    onAdd={(raw) => change({ topics: addTopic(draftRef.current.topics, raw) })}
                  />
                </li>
              )}
            </ul>
          )}

          {/* Closed: the viral score and "edited" on one row of their own
              (nothing in it is a control). Opened, the whole status line rides
              on the speaker row above. */}
          {!expanded && (clip.viral_score != null || clip.user_edited) && (
            <div
              data-testid="clip-badges"
              className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden [&>*]:shrink-0"
            >
              <ScoreBadge label="V" title="Viral" score={clip.viral_score} />
              {clip.user_edited && <EditedPill />}
            </div>
          )}

          {clip.quote && !expanded && <ClipQuote quote={clip.quote} />}
        </div>

        {/* Play row (opened) and the in/out timeline. Closed, the timeline
            runs the full width of the card, under the frame and the text. */}
        <div
          data-testid="clip-timeline"
          className={cn(
            'min-w-0 space-y-1.5',
            expanded ? 'lg:col-start-1 lg:row-start-4' : 'row-start-4 clip-wide:col-span-2',
          )}
        >
          {expanded && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={togglePlay}
                disabled={!src}
                aria-label={playing ? 'Pause' : 'Play clip'}
                className={cn(iconBtn, 'border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary')}
              >
                {active && media?.loading && !playing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : playing ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setLoop((v) => !v)}
                aria-pressed={loop}
                aria-label="Loop between in and out"
                title="Loop between in and out"
                className={cn(
                  iconBtn,
                  loop ? 'border-accent/40 bg-accent/10 text-accent' : 'border-border text-text-tertiary hover:text-text-primary',
                )}
              >
                <Repeat className="h-3.5 w-3.5" />
              </button>
              <span className="ml-1 min-w-0 truncate font-mono text-2xs tabular-nums text-text-secondary">
                {nowMs != null && <>{formatClipTime(nowMs)} · </>}
                {formatDuration(lengthMs)}
              </span>
              {editable && <span className="ml-auto">{resetButton()}</span>}
            </div>
          )}
          {/* The same wrapper in both states, so the timeline is not
              remounted; closed, Reset rides at its end. */}
          <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1">
              <InOutTimeline
                compact={!expanded}
                range={range}
                durationMs={durationMs}
                nowMs={nowMs}
                words={words}
                editable={editable}
                onChange={applyRange}
                onSeek={seekTo}
              />
            </div>
            {editable &&
              !expanded &&
              resetButton(cn('-my-1 inline-flex justify-center px-0', CLIP_CTL_SQ8), true)}
          </div>
        </div>

        {/* In/out, export, review */}
        <div
          data-testid="clip-controls"
          className={cn(
            'min-w-0 space-y-1.5',
            expanded
              ? // -6 px against the 12 px row gap: 6 px under the timeline, as
                // when they shared a block.
                '-mt-1.5 lg:col-start-1 lg:row-start-5'
              : 'row-start-5 clip-wide:col-start-2 clip-wide:row-start-3',
          )}
        >
          {editable ? (
            expanded ? (
              // In at the left edge of the timeline, Out its mirror image
              // ending at the right edge. Too narrow for both: Out wraps
              // below, still at the right.
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5" data-testid="clip-trim">
                <EdgeEditor
                  label="In"
                  valueMs={range.start_ms}
                  onCommit={(ms) => applyRange(moveEdge(rangeRef.current, 'in', ms, durationMs), 'in')}
                  onNudge={(d) => nudge('in', d)}
                />
                <div className="ml-auto">
                  <EdgeEditor
                    label="Out"
                    mirrored
                    valueMs={range.end_ms}
                    onCommit={(ms) => applyRange(moveEdge(rangeRef.current, 'out', ms, durationMs), 'out')}
                    onNudge={(d) => nudge('out', d)}
                  />
                </div>
              </div>
            ) : (
              // One row, In at the left and Out its mirror image flush right,
              // as on the opened card. Too narrow for both (a card at its
              // very narrowest): Out wraps below, still at the right.
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1" data-testid="clip-inout">
                <EdgeEditor
                  variant="inline"
                  label="In"
                  valueMs={range.start_ms}
                  onCommit={(ms) => applyRange(moveEdge(rangeRef.current, 'in', ms, durationMs), 'in')}
                  onNudge={(d) => nudge('in', d)}
                />
                <div className="ml-auto" data-testid="clip-inout-out">
                  <EdgeEditor
                    variant="inline"
                    label="Out"
                    mirrored
                    valueMs={range.end_ms}
                    onCommit={(ms) => applyRange(moveEdge(rangeRef.current, 'out', ms, durationMs), 'out')}
                    onNudge={(d) => nudge('out', d)}
                  />
                </div>
              </div>
            )
          ) : (
            <p className={cn('font-mono tabular-nums text-text-tertiary', expanded ? 'text-xs' : 'text-2xs')}>
              In {formatClipTime(range.start_ms)} · Out {formatClipTime(range.end_ms)}
            </p>
          )}

          {isMoment && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="min-w-0 flex-1 text-2xs text-text-tertiary">
                A transcript moment, not a saved clip. Save it as a clip to edit it.
              </p>
              <HintTooltip hint="Create clip: coming soon">
                <Button type="button" size="sm" variant="secondary" className="h-7 px-2 text-xs" disabled>
                  Create clip
                </Button>
              </HintTooltip>
            </div>
          )}

          <div className={cn('flex flex-wrap items-center', expanded ? 'gap-2' : 'gap-1.5')}>
            {canEdit &&
              // Exports create files on the server, so they are an editor's
              // action; the server checks too. They render the in/out on the
              // card now (saved or not), and a moment exports its own range
              // under its "moment:..." id.
              (audioOnly ? (
                // The server answers an audio-only export with 422; saying
                // so here beats offering buttons that can only fail.
                <section aria-label="Export" className="flex items-center">
                  <p className="text-xs text-text-tertiary" data-testid="export-audio-note">
                    Export needs a video file.
                  </p>
                </section>
              ) : (
                <div className="min-w-0 flex-1">
                  <ClipExports
                    compact={!expanded}
                    snippetId={clip.id}
                    range={range}
                    valid={isValidClip(range, durationMs)}
                    actions={reviewActions}
                  />
                </div>
              ))}
            {!exportsShown && reviewActions}
          </div>
        </div>

        {expanded && (
          // Spans the player, the details and the controls; its content is
          // absolutely placed, so the left column alone sets the height and
          // the transcript ends where that column does (scrolling inside).
          <aside
            aria-label="Transcript"
            className="flex min-h-0 flex-col rounded-lg border border-border bg-bg-primary/40 lg:relative lg:col-start-2 lg:row-span-4 lg:row-start-2"
          >
            <div className="flex max-h-[55vh] min-h-[220px] flex-col lg:absolute lg:inset-0 lg:max-h-none">
              <div className="flex items-center gap-2 px-3 pb-2 pt-3">
                <h4 className={cn('font-semibold uppercase tracking-wider text-text-tertiary', CLIP_TEXT_2XS)}>Transcript</h4>
                {canEdit && (
                  <div className="ml-auto">
                    <ClipTracksControl
                      mediaFileId={clip.media_file_id}
                      fileName={clip.asset_name}
                      speakers={speakers}
                      assignApi={assignApi}
                      open={tracksOpen}
                      onOpenChange={(o) => {
                        setTracksOpen(o)
                        if (!o) setFocusTrack(null)
                      }}
                      focusTrack={focusTrack}
                    />
                  </div>
                )}
              </div>
              <LiveTranscript
                transcript={transcriptSWR.data}
                loading={transcriptSWR.isLoading}
                error={transcriptSWR.error}
                onRetry={() => void transcriptSWR.mutate()}
                nowMs={nowMs}
                range={range}
                onSeek={seekTo}
                onSpeaker={
                  canEdit
                    ? (track) => {
                        setFocusTrack(track)
                        setTracksOpen(true)
                      }
                    : undefined
                }
              />
            </div>
          </aside>
        )}
      </div>
      {assignApi.dialog}
    </article>
  )
})

// ─── Small pieces ─────────────────────────────────────────────────────────────

/** The fade under a quote while more of it is below (a mask, so the text
 *  itself fades whatever the background). */
export const QUOTE_FADE_CLASS =
  '[mask-image:linear-gradient(to_bottom,#000_calc(100%-1.5em),transparent)] [-webkit-mask-image:linear-gradient(to_bottom,#000_calc(100%-1.5em),transparent)]'

/**
 * The closed card's quote. Side by side with the frame it fills whatever the
 * details row has left (absolutely placed, so the text never makes the card
 * taller than the frame); stacked, it shows up to three lines. What does not
 * fit scrolls inside the box (never the page: overscroll is contained), with
 * a soft fade at the bottom while more is below. Text that fits shows no
 * fade and no scrollbar.
 */
function ClipQuote({ quote }: { quote: string }) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [overflowing, setOverflowing] = React.useState(false)
  const [moreBelow, setMoreBelow] = React.useState(false)
  const check = React.useCallback(() => {
    const el = ref.current
    if (!el) return
    const over = el.scrollHeight > el.clientHeight + 1
    setOverflowing(over)
    setMoreBelow(over && el.scrollTop + el.clientHeight < el.scrollHeight - 1)
  }, [])
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    ro.observe(el)
    // The text's own height changes with the text size, not only the box's.
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [quote, check])
  return (
    // At least one line, so a crowded card still shows the start of the quote.
    <div data-testid="clip-quote" className="relative min-h-0 flex-1 clip-wide:min-h-[calc(1.125rem*var(--clip-text,1))]">
      <div
        ref={ref}
        role="region"
        aria-label="Clip quote"
        // A tab stop only while there is something to scroll to.
        tabIndex={overflowing ? 0 : undefined}
        onScroll={check}
        data-testid="clip-quote-scroll"
        data-overflowing={overflowing || undefined}
        className={cn(
          'max-h-[4.5em] overflow-y-auto overflow-x-hidden overscroll-contain rounded-sm border-l-2 border-border pl-2.5 pr-1 leading-normal text-text-secondary clip-wide:absolute clip-wide:inset-0 clip-wide:max-h-none',
          // Chrome and Safari draw the 6 px bar from globals.css; setting
          // scrollbar-width there would replace it with their wider one.
          'supports-[not_selector(::-webkit-scrollbar)]:[scrollbar-width:thin]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
          CLIP_FONT_XS,
          moreBelow && QUOTE_FADE_CLASS,
        )}
      >
        <blockquote title={quote}>&ldquo;{quote}&rdquo;</blockquote>
      </div>
    </div>
  )
}

/** "+ Topic": Enter adds and stays open for the next one, Escape closes.
 *  `subtle`: shown only while the card is hovered or has focus (always on
 *  touch screens), so a card with topics reads like a plain chip row. */
function TopicAdder({ onAdd, subtle, compact }: { onAdd: (raw: string) => void; subtle?: boolean; compact?: boolean }) {
  const [open, setOpen] = React.useState(false)
  const [value, setValue] = React.useState('')
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          'inline-flex items-center gap-0.5 rounded-full border border-dashed border-border px-2 hover-none:py-2 text-text-tertiary transition-opacity hover:border-border-focus hover:text-text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
          compact ? cn('py-0.5 hover-none:min-h-8', CLIP_TEXT_2XS) : cn('py-1', CLIP_TEXT_XS),
          subtle && 'opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 hover-none:opacity-100',
        )}
      >
        <Plus className="h-3 w-3" aria-hidden />
        Topic
      </button>
    )
  }
  return (
    <input
      autoFocus
      value={value}
      maxLength={64}
      placeholder="topic"
      aria-label="New topic"
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => {
        if (value.trim()) onAdd(value)
        setValue('')
        setOpen(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          if (value.trim()) {
            onAdd(value)
            setValue('')
          } else setOpen(false)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          setValue('')
          setOpen(false)
        }
      }}
      className={cn(
        'h-6 hover-none:h-9 w-24 rounded-full border border-border-focus bg-bg-primary px-2 text-text-primary focus:outline-none',
        CLIP_TEXT_2XS,
      )}
    />
  )
}

/** "Saving…", then "Saved" for a moment; a failed save says so and offers Retry. */
function SaveIndicator({ status, onRetry }: { status: AutosaveStatus; onRetry: () => void }) {
  const [showSaved, setShowSaved] = React.useState(false)
  React.useEffect(() => {
    if (status.state !== 'saved') {
      setShowSaved(false)
      return
    }
    setShowSaved(true)
    const t = setTimeout(() => setShowSaved(false), 2500)
    return () => clearTimeout(t)
  }, [status])

  if (status.state === 'pending' || status.state === 'saving') {
    return (
      <span role="status" className="inline-flex items-center gap-1 text-2xs text-text-tertiary">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
        Saving…
      </span>
    )
  }
  if (status.state === 'error') {
    return (
      <span role="alert" className="inline-flex flex-wrap items-center gap-1 text-2xs text-status-error">
        Not saved: {errorMessage(status.error, 'the server refused the change.')}
        <button
          type="button"
          onClick={onRetry}
          className="rounded font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          Retry
        </button>
      </span>
    )
  }
  if (showSaved) {
    return (
      <span role="status" className="inline-flex items-center gap-1 text-2xs text-text-tertiary">
        <Check className="h-3 w-3" aria-hidden />
        Saved
      </span>
    )
  }
  return null
}
