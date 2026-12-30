'use client'

/**
 * What a client sees: a password, then search over the clips of one link.
 *
 * The session lives in this tab's sessionStorage and is dropped whenever the
 * server refuses it. Hiding a button here is a courtesy; the server decides
 * about downloads and trimming on its own.
 */
import * as React from 'react'
import { Loader2, Lock, Unlink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ApiError } from '@/lib/api'
import { clientApi, type BaseClip, type ClientInfo } from '@/lib/library-api'
import { ClipBrowser, type ClipBrowserHandle } from './clip-browser'
import { ClipDialog, errorText } from './clip-dialog'
import { ClipRating } from './clip-rating'

type State =
  | { at: 'loading' }
  | { at: 'gone' }
  | { at: 'error'; message: string }
  | { at: 'locked' }
  | { at: 'open'; session: string; info: ClientInfo }

const statusOf = (err: unknown) => (err instanceof ApiError ? err.status : null)

// Storage can be blocked (private windows); then the password is asked again.
function remember(token: string, session: string | null) {
  try {
    if (session) sessionStorage.setItem(`ff_library_${token}`, session)
    else sessionStorage.removeItem(`ff_library_${token}`)
  } catch {}
}
function remembered(token: string): string | null {
  try {
    return sessionStorage.getItem(`ff_library_${token}`)
  } catch {
    return null
  }
}

export function ClientLibrary({ token }: { token: string }) {
  const [state, setState] = React.useState<State>({ at: 'loading' })
  const [clip, setClip] = React.useState<BaseClip | null>(null)
  const browser = React.useRef<ClipBrowserHandle>(null)
  // The name stays in this browser, so it is typed once.
  const [voter, setVoter] = React.useState('')
  React.useEffect(() => {
    try {
      setVoter(localStorage.getItem('ff_library_voter') ?? '')
    } catch {}
  }, [])
  const saveVoter = (name: string) => {
    setVoter(name)
    try {
      localStorage.setItem('ff_library_voter', name)
    } catch {}
  }

  const refused = React.useCallback((err: unknown) => {
    const status = statusOf(err)
    if (status !== 401 && status !== 404) return false
    remember(token, null)
    setClip(null)
    setState(status === 401 ? { at: 'locked' } : { at: 'gone' })
    return true
  }, [token])

  const enter = React.useCallback(async (session: string) => {
    const info = await clientApi.info(token, session)
    remember(token, session)
    setState({ at: 'open', session, info })
  }, [token])

  const begin = React.useCallback(async () => {
    setState({ at: 'loading' })
    try {
      const session = remembered(token)
      if (session) return await enter(session)
      await clientApi.check(token)
      setState({ at: 'locked' })
    } catch (err) {
      if (!refused(err)) setState({ at: 'error', message: errorText(err) })
    }
  }, [token, enter, refused])
  React.useEffect(() => void begin(), [begin])

  // A refused clip (taken out of the list meanwhile) is a 404 as well, so
  // before calling the link dead, ask about the link itself.
  const guard = async <T,>(work: Promise<T>): Promise<T> => {
    try {
      return await work
    } catch (err) {
      if (statusOf(err) === 401) refused(err)
      else if (statusOf(err) === 404) await clientApi.check(token).catch(refused)
      throw err
    }
  }

  if (state.at === 'open') {
    const { session, info } = state
    return (
      <main className="min-h-dvh bg-bg-primary">
        <div className="mx-auto max-w-6xl space-y-6 px-4 py-8 md:px-6">
          <h1 className="text-xl font-semibold text-text-primary">{info.name}</h1>
          <ClipBrowser<BaseClip>
            ref={browser}
            scope={token}
            load={(q) => guard(clientApi.clips(token, session, q, voter))}
            onOpen={setClip}
            empty={{ title: 'No clips here yet', description: 'New clips show up here as soon as they are shared.' }}
          />
        </div>
        {clip && (
          <ClipDialog
            clip={clip}
            onClose={() => setClip(null)}
            canDownload={info.allow_download}
            canTrim={info.allow_trim}
            cuts={{
              start: (body) => guard(clientApi.cut(token, session, clip.id, body)),
              poll: (id) => guard(clientApi.getCut(token, session, id)),
            }}
          >
            <ClipRating
              key={clip.id}
              clip={clip}
              voter={{ name: voter, setName: saveVoter }}
              vote={async (stars, name) => {
                const next = await guard(clientApi.rate(token, session, clip.id, name, stars))
                setClip({ ...clip, ...next })
                browser.current?.reload()
                return next
              }}
            />
          </ClipDialog>
        )}
      </main>
    )
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-bg-primary p-4">
      {state.at === 'loading' ? (
        <Loader2 className="h-6 w-6 animate-spin text-text-tertiary" aria-label="Loading" />
      ) : state.at === 'locked' ? (
        <PasswordForm onSubmit={async (password) => {
          try {
            await enter((await clientApi.unlock(token, password)).session)
          } catch (err) {
            if (!refused(err)) throw err
          }
        }} />
      ) : (
        <div className="max-w-sm space-y-3 text-center">
          <Unlink className="mx-auto h-8 w-8 text-text-tertiary" aria-hidden />
          <h1 className="text-base font-semibold text-text-primary">
            {state.at === 'gone' ? 'This link does not work any more' : 'The page could not be loaded'}
          </h1>
          <p className="text-sm text-text-secondary">
            {state.at === 'gone' ? 'Ask the person who sent it to you for a new one.' : state.message}
          </p>
          {state.at === 'error' && <Button size="sm" onClick={() => void begin()}>Try again</Button>}
        </div>
      )}
    </main>
  )
}

function PasswordForm({ onSubmit }: { onSubmit: (password: string) => Promise<void> }) {
  const [password, setPassword] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <form
      className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-bg-secondary p-6"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError(null)
        try {
          // Pasted from a message, a password often brings a space along.
          await onSubmit(password.trim())
        } catch (err) {
          setError(errorText(err))
          setBusy(false)
        }
      }}
    >
      <div className="space-y-1 text-center">
        <Lock className="mx-auto h-6 w-6 text-text-tertiary" aria-hidden />
        <h1 className="text-base font-semibold text-text-primary">These clips are protected</h1>
        <p className="text-sm text-text-secondary">Enter the password you were sent.</p>
      </div>
      <Input type="password" aria-label="Password" autoComplete="off" autoFocus value={password}
        onChange={(e) => setPassword(e.target.value)} error={error ?? undefined} />
      <Button type="submit" className="w-full" loading={busy} disabled={!password.trim()}>Open</Button>
    </form>
  )
}
