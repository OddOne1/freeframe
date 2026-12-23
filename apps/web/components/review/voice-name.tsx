'use client'

import * as React from 'react'
import * as Popover from '@radix-ui/react-popover'
import { Check, Pencil } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { TranscriptVoice } from '@/types'

/**
 * Who is speaking, above the lines they say. With `onName` (editors) it is a
 * button that names the voice for the whole file; without, plain text.
 *
 * Naming two voices the same is how a person joins one that recognition
 * split in two, so the project's names are offered to pick from.
 */
export function VoiceName({
  voice,
  knownSpeakers,
  onName,
}: {
  voice: TranscriptVoice
  knownSpeakers: string[]
  onName?: (voice: number, name: string | null) => Promise<void>
}) {
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const inputId = React.useId()

  const text = 'text-xs font-medium text-text-primary'
  if (!onName) {
    return (
      <p data-testid="transcript-speaker" className={cn('px-2 pb-0.5 pt-2.5', text)}>
        {voice.label}
      </p>
    )
  }

  const save = async (name: string | null) => {
    setBusy(true)
    setError(null)
    try {
      await onName(voice.voice, name)
      setOpen(false)
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'The name could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  const typed = draft.trim()
  const suggestions = knownSpeakers
    .filter((n) => n !== voice.name && n.toLowerCase().includes(typed.toLowerCase()))
    .slice(0, 6)

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) {
          setDraft(voice.name ?? '')
          setError(null)
        }
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="transcript-speaker"
          aria-label={`Name ${voice.label}`}
          className={cn(
            'group mt-1.5 flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-left hover:bg-bg-hover/60 hover-none:min-h-11',
            text,
          )}
        >
          <span className="truncate">{voice.label}</span>
          <Pencil
            aria-hidden
            className="h-3 w-3 shrink-0 text-text-tertiary opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 hover-none:opacity-100"
          />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          collisionPadding={12}
          className="z-[60] w-64 rounded-lg border border-border bg-bg-secondary p-3 shadow-xl"
        >
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (typed && !busy) void save(typed)
            }}
          >
            <label htmlFor={inputId} className="block text-xs text-text-secondary">
              Who is {voice.name ? 'this' : voice.label}? Applies to the whole file.
            </label>
            <Input
              id={inputId}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Name"
              maxLength={255}
              autoComplete="off"
              autoFocus
            />
            {suggestions.length > 0 && (
              <ul aria-label="Names in this project">
                {suggestions.map((name) => (
                  <li key={name}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void save(name)}
                      className="w-full truncate rounded-md px-2 py-1.5 text-left text-xs text-text-primary hover:bg-bg-hover disabled:opacity-50 hover-none:min-h-11"
                    >
                      {name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {error && (
              <p role="alert" className="text-xs text-status-error">
                {error}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              {voice.name && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void save(null)}
                >
                  Remove name
                </Button>
              )}
              <Button type="submit" size="sm" disabled={busy || !typed || typed === voice.name}>
                <Check className="h-3.5 w-3.5" aria-hidden />
                Save
              </Button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
