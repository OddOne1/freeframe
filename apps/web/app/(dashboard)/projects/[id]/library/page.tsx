'use client'

import * as React from 'react'
import { useParams, usePathname } from 'next/navigation'
import { Link2, Pencil, Plus, Trash2 } from 'lucide-react'
import useSWR from 'swr'
import {
  ClipBrowser, type ClipBrowserHandle,
} from '@/components/library/clip-browser'
import { ClipDialog, errorText } from '@/components/library/clip-dialog'
import { LinksDialog } from '@/components/library/links-dialog'
import { KINDS, ListPicker } from '@/components/library/save-to-library'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { usePageTitle } from '@/hooks/use-page-title'
import { listsKey, libraryApi, type LibraryList, type ListKind, type TeamClip } from '@/lib/library-api'
import { api } from '@/lib/api'
import type { InOut } from '@/lib/snippet-timing'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { useBreadcrumbStore } from '@/stores/breadcrumb-store'
import type { Project, ProjectMember } from '@/types'

export default function LibraryPage() {
  usePageTitle('Clip library')
  const { id: projectId } = useParams<{ id: string }>()
  const { data: lists, mutate: reloadLists } = useSWR(listsKey(projectId), () => libraryApi.lists(projectId))
  const { data: project } = useSWR<Project>(`/projects/${projectId}`, () => api.get<Project>(`/projects/${projectId}`))
  const { data: members } = useSWR<ProjectMember[]>(`/projects/${projectId}/members`, () =>
    api.get<ProjectMember[]>(`/projects/${projectId}/members`))
  const { user } = useAuthStore()
  const role = members?.find((m) => m.user_id === user?.id)?.role
  // The server refuses the others anyway; this only hides what would fail.
  const canEdit = role === 'owner' || role === 'admin' || role === 'editor'
  const setLabel = useBreadcrumbStore((s) => s.setLabel)
  const pathname = usePathname()
  React.useEffect(() => {
    if (project?.name) setLabel(pathname, projectId, project.name)
    setLabel(pathname, 'library', 'Clip library')
  }, [project?.name, projectId, pathname, setLabel])
  React.useEffect(() => () => useBreadcrumbStore.getState().clear(pathname), [pathname])
  const [listId, setListId] = React.useState<string | null>(null)
  const [open, setOpen] = React.useState<TeamClip | null>(null)
  const [renaming, setRenaming] = React.useState(false)
  const [links, setLinks] = React.useState<string[] | null>(null)
  const [deleting, setDeleting] = React.useState<LibraryList | null>(null)
  const browser = React.useRef<ClipBrowserHandle>(null)
  const list = lists?.find((l) => l.id === listId)

  const show = (id: string | null) => {
    setListId(id)
    setRenaming(false)
  }
  const reload = () => {
    browser.current?.reload()
    void reloadLists()
  }

  return (
    <div className="mx-auto flex max-w-[1600px] flex-col gap-6 p-4 md:flex-row md:p-6">
      <nav aria-label="Lists" className="shrink-0 space-y-4 md:w-56">
        <ListButton active={listId === null} onClick={() => show(null)}>All clips</ListButton>
        {KINDS.map((k) => {
          const own = lists?.filter((l) => l.kind === k.value) ?? []
          return own.length === 0 ? null : (
            <section key={k.value} className="space-y-0.5">
              <h2 className="px-2 text-2xs font-semibold uppercase tracking-wider text-text-tertiary">{k.plural}</h2>
              {own.map((l) => (
                <ListButton key={l.id} active={l.id === listId} onClick={() => show(l.id)} count={l.clip_count} shared={l.shared}>
                  {l.name}
                </ListButton>
              ))}
            </section>
          )
        })}
        {canEdit && (
          <NewList projectId={projectId} onMade={async (made) => {
            await reloadLists()
            show(made.id)
          }} />
        )}
      </nav>

      <div className="min-w-0 flex-1 space-y-5">
        <header className="flex flex-wrap items-center gap-2">
          {list && renaming ? (
            <RenameList list={list} onDone={() => {
              setRenaming(false)
              reload()
            }} />
          ) : (
            <h1 className="min-w-0 flex-1 truncate text-lg font-semibold text-text-primary">{list?.name ?? 'Clip library'}</h1>
          )}
          {list?.can_manage && !renaming && (
            <Button size="sm" variant="ghost" onClick={() => setRenaming(true)}>
              <Pencil className="h-3.5 w-3.5" /> Rename
            </Button>
          )}
          {list?.can_manage && (
            <Button size="sm" variant="ghost" onClick={() => setDeleting(list)}>
              <Trash2 className="h-3.5 w-3.5" /> Delete list
            </Button>
          )}
          {canEdit && (
            <Button size="sm" variant="secondary" onClick={() => setLinks(list ? [list.id] : [])}>
              <Link2 className="h-3.5 w-3.5" /> {list ? 'Share with a client' : 'Client links'}
            </Button>
          )}
        </header>
        <ClipBrowser<TeamClip>
          ref={browser}
          scope={`team:${projectId}`}
          load={(q) => libraryApi.clips(projectId, q)}
          listId={listId}
          onOpen={setOpen}
          empty={list
            ? { title: 'This list is empty', description: 'Save a SocialSnippet clip to it, or open a saved clip and tick this list.' }
            : { title: 'No saved clips yet', description: 'Open a project’s SocialSnippet page and use the bookmark on a clip.' }}
        />
      </div>

      {open && (
        <TeamClipDialog clip={open} onClose={() => setOpen(null)} onChanged={(next) => {
          setOpen(next)
          reload()
        }} />
      )}
      {links && <LinksDialog projectId={projectId} startWith={links} onClose={() => setLinks(null)} />}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete the list “${deleting?.name ?? ''}”?`}
        description={`The clips stay in the library.${deleting?.shared ? ' Client links stop showing this list.' : ''}`}
        confirmLabel="Delete list"
        variant="danger"
        onConfirm={async () => {
          if (!deleting) return
          await libraryApi.deleteList(deleting.id)
          show(null)
          reload()
        }}
      />
    </div>
  )
}

function ListButton({ active, onClick, count, shared, children }: {
  active: boolean
  onClick: () => void
  count?: number
  shared?: boolean
  children: React.ReactNode
}) {
  return (
    <button type="button" onClick={onClick} aria-current={active ? 'true' : undefined}
      className={cn(
        'flex h-8 hover-none:h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
        active ? 'bg-accent/10 font-medium text-accent' : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
      )}>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shared && <Link2 className="h-3 w-3 shrink-0" aria-label="Shared with clients" />}
      {count !== undefined && <span className="text-xs tabular-nums text-text-tertiary">{count}</span>}
    </button>
  )
}

function RenameList({ list, onDone }: { list: LibraryList; onDone: () => void }) {
  const [name, setName] = React.useState(list.name)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <form className="flex min-w-0 flex-1 flex-wrap items-center gap-2" onSubmit={async (e) => {
      e.preventDefault()
      setError(null)
      try {
        await libraryApi.patchList(list.id, { name: name.trim() })
        onDone()
      } catch (err) {
        setError(errorText(err))
      }
    }}>
      <Input aria-label="List name" autoFocus value={name} maxLength={120} error={error ?? undefined}
        onChange={(e) => setName(e.target.value)} />
      <Button type="submit" size="sm" disabled={!name.trim()}>Save</Button>
      <Button type="button" size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
    </form>
  )
}

function NewList({ projectId, onMade }: {
  projectId: string
  onMade: (l: LibraryList) => Promise<void>
}) {
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState('')
  const [kind, setKind] = React.useState<ListKind>('person')
  const [error, setError] = React.useState<string | null>(null)
  if (!open) {
    return (
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <Plus className="h-3.5 w-3.5" /> New list
      </Button>
    )
  }
  return (
    <form className="space-y-2" onSubmit={async (e) => {
      e.preventDefault()
      setError(null)
      try {
        await onMade(await libraryApi.createList(projectId, name.trim(), kind))
        setName('')
        setOpen(false)
      } catch (err) {
        setError(errorText(err))
      }
    }}>
      <Input aria-label="List name" placeholder="List name" autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
      <select aria-label="Kind of list" value={kind} onChange={(e) => setKind(e.target.value as ListKind)}
        className="h-9 w-full rounded-md border border-border bg-bg-secondary px-2 text-sm text-text-primary focus:outline-none focus:ring-1 focus:ring-border-focus">
        {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
      </select>
      {error && <p role="alert" className="text-xs text-status-error">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!name.trim()}>Create</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  )
}

function TeamClipDialog({ clip, onClose, onChanged }: {
  clip: TeamClip
  onClose: () => void
  /** null: the clip is gone. */
  onChanged: (clip: TeamClip | null) => void
}) {
  const [title, setTitle] = React.useState(clip.title)
  const [topics, setTopics] = React.useState(clip.topics.join(', '))
  const [lists, setLists] = React.useState(() => clip.lists.map((l) => l.id))
  const [range, setRange] = React.useState<InOut>({ start_ms: clip.in_ms, end_ms: clip.out_ms })
  const [confirming, setConfirming] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function act(work: () => Promise<TeamClip | null>) {
    setBusy(true)
    setError(null)
    try {
      onChanged(await work())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const wanted = topics.split(',').map((t) => t.trim()).filter(Boolean)
  const dirty = title.trim() !== clip.title || wanted.join('|') !== clip.topics.join('|')
    || range.start_ms !== clip.in_ms || range.end_ms !== clip.out_ms
    || lists.length !== clip.lists.length || clip.lists.some((l) => !lists.includes(l.id))

  return (
    <ClipDialog
      clip={clip}
      onClose={onClose}
      canDownload={clip.status === 'ready'}
      canTrim
      onRange={setRange}
      cuts={{ start: (body) => libraryApi.cut(clip.id, body), poll: libraryApi.getCut }}
    >
      <p className="text-xs text-text-tertiary">
        From {clip.source_name}
        {!clip.source_available && '. The original has been deleted; this copy is kept.'}
      </p>
      {clip.status === 'failed' && (
        <p role="alert" className="text-sm text-status-error">Saving this clip failed. {clip.error}</p>
      )}
      {clip.can_edit && (
        <div className="space-y-3 border-t border-border pt-3">
          <Input label="Title" value={title} maxLength={255} onChange={(e) => setTitle(e.target.value)} />
          <Input label="Topics, separated by commas" value={topics} onChange={(e) => setTopics(e.target.value)} />
          <ListPicker projectId={clip.project_id} value={lists} onChange={setLists} />
          {error && <p role="alert" className="text-sm text-status-error">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!dirty || !title.trim()} loading={busy} onClick={() => void act(() =>
              libraryApi.patchClip(clip.id, {
                title: title.trim(), topics: wanted, list_ids: lists,
                in_ms: Math.round(range.start_ms), out_ms: Math.round(range.end_ms),
              }))}>
              Save changes
            </Button>
            {clip.status === 'failed' && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => libraryApi.retryClip(clip.id))}>
                Try again
              </Button>
            )}
            {confirming ? (
              <>
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => void act(async () => {
                  await libraryApi.deleteClip(clip.id)
                  return null
                })}>Delete this copy</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Keep it</Button>
              </>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
                <Trash2 className="h-3.5 w-3.5" /> Delete
              </Button>
            )}
          </div>
        </div>
      )}
    </ClipDialog>
  )
}
