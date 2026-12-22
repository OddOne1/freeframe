'use client'

/** Client links: make one, see what clients did with it, switch it off. */
import * as React from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowLeft, Copy, Plus, Trash2, X } from 'lucide-react'
import useSWR, { useSWRConfig } from 'swr'
import { LabelledSwitch } from '@/components/snippets/snippet-ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  linksKey, listsKey, libraryApi, linkUrl, suggestPassword, type LibraryLink, type LinkActivity,
} from '@/lib/library-api'
import { formatClipTime } from '@/lib/snippet-timing'
import { cn } from '@/lib/utils'
import { CLOSE_CLASS, DIALOG_CLASS, errorText, OVERLAY_CLASS } from './clip-dialog'
import { ListPicker } from './save-to-library'

type View = { name: 'all' } | { name: 'new' } | { name: 'one'; id: string }

export function LinksDialog({ projectId, startWith, onClose }: {
  projectId: string
  startWith: string[]
  onClose: () => void
}) {
  const { data: links, error } = useSWR(linksKey(projectId), () => libraryApi.links(projectId))
  const { mutate } = useSWRConfig()
  const [view, setView] = React.useState<View>(startWith.length ? { name: 'new' } : { name: 'all' })
  /** Shown once: the server keeps only a hash. */
  const [fresh, setFresh] = React.useState<{ id: string; password: string } | null>(null)
  const changed = () => Promise.all([mutate(linksKey(projectId)), mutate(listsKey(projectId))])
  const current = view.name === 'one' ? links?.find((l) => l.id === view.id) : undefined

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className={OVERLAY_CLASS} />
        <Dialog.Content aria-describedby={undefined} className={cn(DIALOG_CLASS, 'max-w-lg')}>
          <Dialog.Close className={CLOSE_CLASS} aria-label="Close">
            <X className="h-4 w-4" />
          </Dialog.Close>
          <Dialog.Title className="flex items-center gap-2 pr-8 text-base font-semibold text-text-primary">
            {view.name !== 'all' && (
              <button type="button" aria-label="All client links" onClick={() => setView({ name: 'all' })}
                className="rounded p-0.5 text-text-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50">
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            {view.name === 'new' ? 'New client link' : current?.name ?? 'Client links'}
          </Dialog.Title>
          <div className="mt-4">
            {view.name === 'new' ? (
              <NewLink projectId={projectId} startWith={startWith} onMade={async (link, password) => {
                setFresh({ id: link.id, password })
                await changed()
                setView({ name: 'one', id: link.id })
              }} />
            ) : current ? (
              <OneLink key={current.id} projectId={projectId} link={current} password={fresh?.id === current.id ? fresh.password : null}
                onPassword={(password) => setFresh({ id: current.id, password })} onChanged={changed}
                onDeleted={async () => {
                  setView({ name: 'all' })
                  await changed()
                }} />
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-text-secondary">
                  A client opens the link with a password, searches your lists, and trims and downloads clips. They
                  cannot change anything of yours.
                </p>
                {error && <p role="alert" className="text-sm text-status-error">{errorText(error)}</p>}
                {links?.map((l) => (
                  <button key={l.id} type="button" onClick={() => setView({ name: 'one', id: l.id })}
                    className="flex w-full items-center gap-3 rounded-md border border-border px-3 py-2 text-left hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-text-primary">{l.name}</span>
                      <span className="block truncate text-xs text-text-tertiary">
                        {l.lists.map((x) => x.name).join(', ') || 'No lists'} · {l.clip_count} clips
                      </span>
                    </span>
                    <LinkState link={l} />
                  </button>
                ))}
                <Button type="button" size="sm" onClick={() => setView({ name: 'new' })}>
                  <Plus className="h-3.5 w-3.5" /> New client link
                </Button>
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function LinkState({ link }: { link: LibraryLink }) {
  const expired = link.expires_at !== null && new Date(link.expires_at) <= new Date()
  const [text, colour] = !link.is_enabled ? ['Off', 'text-text-tertiary']
    : expired ? ['Expired', 'text-status-warning'] : ['On', 'text-status-success']
  return <span className={cn('shrink-0 text-xs font-medium', colour)}>{text}</span>
}

/** The end of the chosen day, where the person choosing it is. */
const endOfDay = (day: string) => (day ? new Date(`${day}T23:59:59`).toISOString() : null)
const localDay = (iso: string | null) => {
  if (!iso) return ''
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function NewLink({ projectId, startWith, onMade }: {
  projectId: string
  startWith: string[]
  onMade: (link: LibraryLink, password: string) => Promise<void>
}) {
  const [name, setName] = React.useState('')
  const [password, setPassword] = React.useState(suggestPassword)
  const [lists, setLists] = React.useState(startWith)
  const [day, setDay] = React.useState('')
  const [allowDownload, setAllowDownload] = React.useState(true)
  const [allowTrim, setAllowTrim] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function make(e: React.FormEvent) {
    e.preventDefault()
    if (!lists.length) return setError('Choose at least one list to share.')
    setBusy(true)
    setError(null)
    try {
      const link = await libraryApi.createLink({
        project_id: projectId, name: name.trim(), password, list_ids: lists, expires_at: endOfDay(day),
        allow_download: allowDownload, allow_trim: allowTrim,
      })
      await onMade(link, password)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <form onSubmit={make} className="space-y-4">
      <Input label="Name (the client sees it)" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
      <ListPicker projectId={projectId} value={lists} onChange={setLists} canCreate={false} />
      <label className="block space-y-1.5 text-sm font-medium text-text-secondary">
        Password
        <input value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} maxLength={72}
          autoComplete="off" spellCheck={false}
          className="block h-9 w-full rounded-md border border-border bg-bg-secondary px-3 font-mono text-sm text-text-primary focus:outline-none focus:ring-1 focus:ring-border-focus" />
      </label>
      <Expiry day={day} onChange={setDay} />
      <LabelledSwitch label="Allow downloads" checked={allowDownload} onCheckedChange={setAllowDownload} />
      <LabelledSwitch label="Allow trimming" description="Changes only the file they download."
        checked={allowTrim} onCheckedChange={setAllowTrim} />
      {error && <p role="alert" className="text-sm text-status-error">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" size="sm" loading={busy}>Create link</Button>
      </div>
    </form>
  )
}

function Expiry({ day, onChange }: { day: string; onChange: (day: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label className="flex items-center gap-2 font-medium text-text-secondary">
        Works until
        <input type="date" value={day} onChange={(e) => onChange(e.target.value)}
          className="h-9 rounded-md border border-border bg-bg-secondary px-2 text-sm font-normal text-text-primary focus:outline-none focus:ring-1 focus:ring-border-focus" />
      </label>
      {day ? (
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange('')}>No end date</Button>
      ) : (
        <span className="text-xs text-text-tertiary">No end date</span>
      )}
    </div>
  )
}

function OneLink({ projectId, link, password, onPassword, onChanged, onDeleted }: {
  projectId: string
  link: LibraryLink
  password: string | null
  onPassword: (password: string) => void
  onChanged: () => Promise<unknown>
  onDeleted: () => Promise<void>
}) {
  const { data: activity } = useSWR(`/library/links/${link.id}/activity`, () => libraryApi.activity(link.id))
  const [lists, setLists] = React.useState(() => link.lists.map((l) => l.id))
  const [copied, setCopied] = React.useState(false)
  const [confirming, setConfirming] = React.useState<'delete' | 'password' | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const url = linkUrl(link.token)

  async function act(work: () => Promise<unknown>) {
    setError(null)
    try {
      await work()
      await onChanged()
    } catch (err) {
      setError(errorText(err))
    }
  }
  const patch = (body: Parameters<typeof libraryApi.patchLink>[1]) => act(() => libraryApi.patchLink(link.id, body))
  const same = lists.length === link.lists.length && link.lists.every((l) => lists.includes(l.id))

  return (
    <div className="space-y-4">
      <div className="space-y-2 rounded-md border border-border bg-bg-primary p-3 text-sm">
        <p className="break-all font-mono text-xs text-text-primary">{url}</p>
        {password ? (
          <p className="text-text-secondary">
            Password: <span className="select-all font-mono text-text-primary">{password}</span>
            <span className="mt-0.5 block text-xs text-text-tertiary">Copy it now. It cannot be shown again.</span>
          </p>
        ) : (
          <p className="text-xs text-text-tertiary">The password was shown when it was set. You can set a new one.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" onClick={() => {
            void navigator.clipboard.writeText(password ? `${url}\nPassword: ${password}` : url).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            }, () => setError('Copying was blocked. Select the text instead.'))
          }}>
            <Copy className="h-3.5 w-3.5" />
            {copied ? 'Copied' : password ? 'Copy link and password' : 'Copy link'}
          </Button>
          {confirming === 'password' ? (
            <>
              <Button type="button" size="sm" variant="destructive" onClick={() => {
                const next = suggestPassword()
                setConfirming(null)
                void act(async () => {
                  await libraryApi.patchLink(link.id, { password: next })
                  onPassword(next)
                })
              }}>Replace, and sign clients out</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button>
            </>
          ) : (
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming('password')}>New password</Button>
          )}
        </div>
      </div>
      <p className="text-xs text-text-tertiary">
        Clients see {link.clip_count} {link.clip_count === 1 ? 'clip' : 'clips'}: the ready ones in these lists, from
        projects you can edit.
      </p>
      <LabelledSwitch label="Link works" description="Switching it off stops open pages and videos at once."
        checked={link.is_enabled} onCheckedChange={(is_enabled) => void patch({ is_enabled })} />
      <LabelledSwitch label="Allow downloads" checked={link.allow_download}
        onCheckedChange={(allow_download) => void patch({ allow_download })} />
      <LabelledSwitch label="Allow trimming" checked={link.allow_trim}
        onCheckedChange={(allow_trim) => void patch({ allow_trim })} />
      <Expiry day={localDay(link.expires_at)} onChange={(day) => void patch({ expires_at: endOfDay(day) })} />
      <ListPicker projectId={projectId} value={lists} onChange={setLists} canCreate={false} />
      {!same && (
        <Button type="button" size="sm" disabled={!lists.length} onClick={() => void patch({ list_ids: lists })}>
          Save lists
        </Button>
      )}
      <Activity rows={activity} />
      {error && <p role="alert" className="text-sm text-status-error">{error}</p>}
      <div className="flex gap-2 border-t border-border pt-3">
        {confirming === 'delete' ? (
          <>
            <Button type="button" size="sm" variant="destructive" onClick={() => void act(async () => {
              await libraryApi.deleteLink(link.id)
              await onDeleted()
            })}>Delete this link</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(null)}>Keep it</Button>
          </>
        ) : (
          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming('delete')}>
            <Trash2 className="h-3.5 w-3.5" /> Delete link
          </Button>
        )}
      </div>
    </div>
  )
}

function Activity({ rows }: { rows: LinkActivity[] | undefined }) {
  if (!rows) return null
  return (
    <section>
      <h3 className="mb-1.5 text-sm font-medium text-text-secondary">What clients did</h3>
      {rows.length === 0 ? (
        <p className="text-xs text-text-tertiary">Nobody has opened this link yet.</p>
      ) : (
        <ul className="max-h-40 space-y-1 overflow-y-auto text-xs text-text-secondary">
          {rows.map((r, i) => (
            <li key={i} className="flex justify-between gap-3">
              <span className="min-w-0 truncate">
                {r.action === 'opened' ? 'Opened the link' : (
                  <>
                    Downloaded “{r.clip_title}”
                    {r.detail && ` (${formatClipTime(r.detail.start_ms)} to ${formatClipTime(r.detail.end_ms)}, ${r.detail.aspect})`}
                  </>
                )}
              </span>
              <time dateTime={r.created_at} className="shrink-0 text-text-tertiary">
                {new Date(r.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
