'use client'

/** "Save to library" on a SocialSnippet clip: which lists, and how much room. */
import * as React from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { BookmarkPlus, Check, X } from 'lucide-react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { listsKey, libraryApi, type ListKind } from '@/lib/library-api'
import { cn } from '@/lib/utils'
import { CLOSE_CLASS, DIALOG_CLASS, errorText, OVERLAY_CLASS } from './clip-dialog'

export const KINDS: { value: ListKind; label: string; plural: string }[] = [
  { value: 'person', label: 'Person', plural: 'People' },
  { value: 'event', label: 'Event', plural: 'Events' },
  { value: 'topic', label: 'Topic', plural: 'Topics' },
  { value: 'collection', label: 'Collection', plural: 'Collections' },
]
const ROOM = [0, 2, 5, 10]
const SELECT =
  'h-9 hover-none:h-11 rounded-md border border-border bg-bg-secondary px-2 text-sm text-text-primary focus:outline-none focus:ring-1 focus:ring-border-focus'

export function SaveToLibrary({
  projectId,
  sourceId,
  title,
  range,
  disabled,
  className,
  iconClassName,
}: {
  projectId: string
  sourceId: string
  title: string
  /** The in/out on screen, saved or not, as for an export. */
  range: { start_ms: number; end_ms: number }
  disabled?: boolean
  className?: string
  iconClassName?: string
}) {
  const [open, setOpen] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
        aria-label={saved ? 'Saved to library. Save again' : 'Save to library'}
        title={saved ? 'Saved to library' : 'Save to library'}
        className={cn(className, saved && 'text-accent')}
      >
        {saved ? <Check className={iconClassName} /> : <BookmarkPlus className={iconClassName} />}
      </button>
      {open && (
        <SaveDialog
          projectId={projectId}
          sourceId={sourceId}
          title={title}
          range={range}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setSaved(true)
            setOpen(false)
          }}
        />
      )}
    </>
  )
}

function SaveDialog({
  projectId,
  sourceId,
  title: initialTitle,
  range,
  onClose,
  onSaved,
}: {
  projectId: string
  sourceId: string
  title: string
  range: { start_ms: number; end_ms: number }
  onClose: () => void
  onSaved: () => void
}) {
  const [title, setTitle] = React.useState(initialTitle)
  const [chosen, setChosen] = React.useState<string[]>([])
  const [room, setRoom] = React.useState(0)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      await libraryApi.save({
        source_id: sourceId,
        start_ms: Math.round(range.start_ms),
        end_ms: Math.round(range.end_ms),
        title: title.trim() || undefined,
        list_ids: chosen,
        extra_ms: room * 1000,
      })
      onSaved()
    } catch (err) {
      setError(errorText(err))
      setSaving(false)
    }
  }

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className={OVERLAY_CLASS} />
        {/* The clip card's keyboard shortcuts must not see what is typed here. */}
        <Dialog.Content className={cn(DIALOG_CLASS, 'max-w-md')} onKeyDown={(e) => e.stopPropagation()}>
          <Dialog.Close className={CLOSE_CLASS} aria-label="Close">
            <X className="h-4 w-4" />
          </Dialog.Close>
          <Dialog.Title className="text-base font-semibold text-text-primary">Save to library</Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-text-secondary">
            Saves a copy. Later changes here do not change it, and nothing done to the copy changes this clip.
          </Dialog.Description>
          <form onSubmit={save} className="mt-4 space-y-4">
            <Input label="Title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={255}
              placeholder="First words of the clip" />
            <ListPicker projectId={projectId} value={chosen} onChange={setChosen} />
            <label className="block space-y-1.5 text-sm text-text-secondary">
              <span className="block font-medium">Extra room for trimming</span>
              <select value={room} onChange={(e) => setRoom(Number(e.target.value))} className={cn(SELECT, 'w-full')}>
                {ROOM.map((s) => (
                  <option key={s} value={s}>
                    {s === 0 ? 'None' : `${s} seconds before and after`}
                  </option>
                ))}
              </select>
              {room > 0 && (
                <span className="block text-xs text-text-tertiary">
                  Clients with a link can watch and hear this extra material.
                </span>
              )}
            </label>
            {error && (
              <p role="alert" className="text-sm text-status-error">{error}</p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={onClose}>Cancel</Button>
              <Button type="submit" size="sm" loading={saving}>Save</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/** Tick lists, or make a new one. Used wherever a clip or link names lists. */
export function ListPicker({
  projectId,
  value,
  onChange,
  canCreate = true,
}: {
  projectId: string
  value: string[]
  onChange: (ids: string[]) => void
  canCreate?: boolean
}) {
  const { data: lists } = useSWR(listsKey(projectId), () => libraryApi.lists(projectId))
  const { mutate } = useSWRConfig()
  const [name, setName] = React.useState('')
  const [kind, setKind] = React.useState<ListKind>('person')
  const [error, setError] = React.useState<string | null>(null)

  async function create() {
    if (!name.trim()) return
    setError(null)
    try {
      const made = await libraryApi.createList(projectId, name.trim(), kind)
      await mutate(listsKey(projectId))
      onChange([...value, made.id])
      setName('')
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-1.5 text-sm font-medium text-text-secondary">Lists</legend>
      {lists && lists.length > 0 ? (
        <div className="max-h-44 overflow-y-auto rounded-md border border-border p-1">
          {lists.map((l) => (
            <label key={l.id}
              className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 hover-none:py-2.5 text-sm text-text-primary hover:bg-bg-hover">
              <input
                type="checkbox"
                checked={value.includes(l.id)}
                onChange={(e) => onChange(e.target.checked ? [...value, l.id] : value.filter((i) => i !== l.id))}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span className="min-w-0 flex-1 truncate">{l.name}</span>
              {l.shared && <span className="text-2xs text-status-warning">Clients can see this</span>}
            </label>
          ))}
        </div>
      ) : (
        <p className="text-xs text-text-tertiary">{lists ? 'No lists yet.' : 'Loading lists…'}</p>
      )}
      {canCreate && (
        <div className="flex flex-wrap gap-2">
          <input
            aria-label="New list name"
            placeholder="New list, for example an athlete"
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void create()
              }
            }}
            className={cn(SELECT, 'min-w-32 flex-1')}
          />
          <select aria-label="Kind of list" value={kind} onChange={(e) => setKind(e.target.value as ListKind)} className={SELECT}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>{k.label}</option>
            ))}
          </select>
          <Button type="button" size="md" variant="secondary" onClick={() => void create()} disabled={!name.trim()}>
            Add
          </Button>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-status-error">{error}</p>}
    </fieldset>
  )
}
