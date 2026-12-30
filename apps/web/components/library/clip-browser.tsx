'use client'

/**
 * Search, filters and the grid of saved clips: the same component for the
 * team's library page and a client's page. It is given a `load` function and
 * knows nothing about who is asking.
 */
import * as React from 'react'
import useSWRInfinite from 'swr/infinite'
import { Film, Loader2, Search, SearchX, Star, TriangleAlert } from 'lucide-react'
import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import type { BaseClip, ClipPage, ClipQuery, LibrarySort, TeamClip } from '@/lib/library-api'
import { cn, resolveApiMediaUrl } from '@/lib/utils'
import { errorText } from './clip-dialog'

const SORTS: { value: LibrarySort; label: string }[] = [
  { value: 'relevance', label: 'Best match' },
  { value: 'newest', label: 'Newest' },
  { value: 'title', label: 'Title' },
  { value: 'shortest', label: 'Shortest' },
  { value: 'longest', label: 'Longest' },
]
const FIELD =
  'h-9 hover-none:h-11 rounded-md border border-border bg-bg-secondary px-2.5 text-sm text-text-primary focus:outline-none focus:ring-1 focus:ring-border-focus'

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = React.useState(value)
  React.useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return settled
}

export interface ClipBrowserProps<C extends BaseClip> {
  /** Part of the cache key: pages of two different readers never mix. */
  scope: string
  load: (q: ClipQuery) => Promise<ClipPage<C>>
  onOpen: (clip: C) => void
  /** Chosen outside (the team's sidebar); undefined shows a list filter here. */
  listId?: string | null
  empty: { title: string; description: string }
}

export interface ClipBrowserHandle {
  reload: () => void
}

function ClipBrowserInner<C extends BaseClip>(
  { scope, load, onOpen, listId, empty }: ClipBrowserProps<C>,
  ref: React.ForwardedRef<ClipBrowserHandle>,
) {
  const [text, setText] = React.useState('')
  const q = useDebounced(text.trim(), 250)
  const [ownList, setOwnList] = React.useState('')
  const [speaker, setSpeaker] = React.useState('')
  const [topic, setTopic] = React.useState('')
  const [sort, setSort] = React.useState<LibrarySort>('relevance')
  const list_id = listId === undefined ? ownList : listId

  const swr = useSWRInfinite<ClipPage<C>>(
    (index, previous: ClipPage<C> | null) =>
      previous && previous.page * previous.page_size >= previous.total
        ? null
        : ['library-clips', scope, q, list_id, speaker, topic, sort, index + 1],
    ([, , , , , , , page]) => load({ q, list_id, speaker, topic, sort, page: page as number }),
    {
      keepPreviousData: true,
      shouldRetryOnError: false,
      // A clip being saved turns ready by itself.
      refreshInterval: (pages) =>
        pages?.some((p) => p.items.some((c) => (c as Partial<TeamClip>).status === 'rendering')) ? 3000 : 0,
    },
  )
  const { mutate } = swr
  React.useImperativeHandle(ref, () => ({ reload: () => void mutate() }), [mutate])

  const pages = swr.data ?? []
  const first = pages[0]
  const total = first?.total ?? 0
  const clips = pages.flatMap((p) => p.items)
  const exact = clips.filter((c) => c.match !== 'close')
  const close = clips.filter((c) => c.match === 'close')
  const filtered = Boolean(q || ownList || speaker || topic)
  const facets = first?.facets

  return (
    <div className="space-y-5">
      <div className="space-y-2.5">
        <label className="relative block">
          <span className="sr-only">Search clips</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-tertiary" aria-hidden />
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Search by name, topic or what is said"
            maxLength={200}
            className={cn(FIELD, 'h-11 w-full pl-9 text-base')}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          {listId === undefined && facets && facets.lists.length > 1 && (
            <Filter label="All lists" value={ownList} onChange={setOwnList}
              options={facets.lists.map((l) => ({ value: l.id, label: `${l.name} (${l.count})` }))} />
          )}
          {facets && (facets.speakers.length > 0 || speaker) && (
            <Filter label="Everyone" value={speaker} onChange={setSpeaker}
              options={facets.speakers.map((s) => ({ value: s.name, label: `${s.name} (${s.count})` }))} />
          )}
          {facets && (facets.topics.length > 0 || topic) && (
            <Filter label="All topics" value={topic} onChange={setTopic}
              options={facets.topics.map((t) => ({ value: t.name, label: `${t.name} (${t.count})` }))} />
          )}
          <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as LibrarySort)}
            className={cn(FIELD, 'sm:ml-auto')}>
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </div>
      </div>

      <p aria-live="polite" className="sr-only">{first ? `${total} clips` : ''}</p>
      {!first && swr.isLoading ? (
        <div className="flex justify-center py-16" aria-busy="true">
          <Loader2 className="h-5 w-5 animate-spin text-text-tertiary" aria-label="Loading clips" />
        </div>
      ) : swr.error && !first ? (
        <EmptyState icon={TriangleAlert} title="The clips could not be loaded" description={errorText(swr.error)}
          action={{ label: 'Try again', onClick: () => void mutate() }} />
      ) : clips.length === 0 ? (
        filtered ? (
          <EmptyState icon={SearchX} title="Nothing comes close" description="Try another word or fewer filters." />
        ) : (
          <EmptyState icon={Film} title={empty.title} description={empty.description} />
        )
      ) : (
        <div className="space-y-6">
          {exact.length > 0 && <Grid clips={exact} onOpen={onOpen} />}
          {close.length > 0 && (
            <section aria-label="Close matches">
              <h2 className="mb-3 text-sm font-semibold text-text-secondary">
                {exact.length > 0 ? 'These come close' : 'No exact match. These come close'}
              </h2>
              <Grid clips={close} onOpen={onOpen} />
            </section>
          )}
          {clips.length < total && (
            <div className="flex justify-center">
              <Button variant="secondary" size="sm" loading={swr.isValidating} onClick={() => void swr.setSize(swr.size + 1)}>
                Show more
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** forwardRef drops the type parameter; this puts it back. */
export const ClipBrowser = React.forwardRef(ClipBrowserInner) as <C extends BaseClip>(
  props: ClipBrowserProps<C> & { ref?: React.Ref<ClipBrowserHandle> },
) => React.ReactElement

function Filter({
  label,
  value,
  onChange,
  options,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  options: { value: string; label: string }[]
}) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
      className={cn(FIELD, 'max-w-[12rem]', value && 'border-accent/40 text-accent')}>
      <option value="">{label}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  )
}

function Grid<C extends BaseClip>({ clips, onOpen }: { clips: C[]; onOpen: (c: C) => void }) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-4">
      {clips.map((c) => (
        <li key={c.id}>
          <Tile clip={c} onOpen={() => onOpen(c)} />
        </li>
      ))}
    </ul>
  )
}

function Tile({ clip, onOpen }: { clip: BaseClip & Partial<Pick<TeamClip, 'status'>>; onOpen: () => void }) {
  const seconds = Math.round((clip.out_ms - clip.in_ms) / 1000)
  const thumb = resolveApiMediaUrl(clip.thumbnail_url)
  const note = clip.status === 'rendering' ? 'Saving…' : clip.status === 'failed' ? 'Saving failed' : null
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex h-full w-full flex-col overflow-hidden rounded-lg border border-border bg-bg-secondary text-left transition-colors hover:border-border-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
    >
      <span className="relative block aspect-video w-full overflow-hidden bg-black">
        {thumb && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt="" loading="lazy" className="h-full w-full object-contain" />
        )}
        {note && (
          <span className={cn('absolute inset-0 flex items-center justify-center bg-black/60 text-xs',
            clip.status === 'failed' ? 'text-status-error' : 'text-white')}>
            {note}
          </span>
        )}
        <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-2xs tabular-nums text-white">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </span>
      </span>
      <span className="block space-y-1 p-3">
        <span className="line-clamp-2 block text-sm font-medium text-text-primary">{clip.title}</span>
        {clip.speaker && <span className="block truncate text-xs text-text-secondary">{clip.speaker}</span>}
        {clip.votes > 0 && (
          <span className="flex items-center gap-1 text-xs tabular-nums text-text-secondary">
            <Star className="h-3 w-3 fill-status-warning text-status-warning" aria-hidden />
            {clip.rating} ({clip.votes})
          </span>
        )}
        {clip.transcript && <span className="line-clamp-2 block text-xs text-text-tertiary">{clip.transcript}</span>}
      </span>
    </button>
  )
}
