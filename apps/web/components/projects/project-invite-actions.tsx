'use client'

import * as React from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import type { ProjectInviteStatus } from '@/types'

/**
 * Accept / Decline for one project invite. Used by the notification drawer,
 * the notifications page and the invite page the email links to.
 *
 * Accepting opens the project (a full navigation, so the project list and
 * sidebar pick up the new membership). Declining just reports back.
 */
export function ProjectInviteActions({
  inviteId,
  projectId,
  status,
  onAnswered,
  size = 'sm',
}: {
  inviteId: string
  projectId: string
  status: ProjectInviteStatus | null | undefined
  onAnswered?: (status: ProjectInviteStatus) => void
  size?: 'sm' | 'md'
}) {
  const [busy, setBusy] = React.useState<'accept' | 'decline' | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [answered, setAnswered] = React.useState<ProjectInviteStatus | null>(null)
  const current = answered ?? status

  if (current === 'accepted') {
    return (
      <a
        href={`/projects/${projectId}`}
        className="text-xs font-medium text-accent hover:underline"
        onClick={(e) => e.stopPropagation()}
      >
        Accepted · Open project
      </a>
    )
  }
  if (current === 'declined') return <span className="text-xs text-text-tertiary">Declined</span>
  if (current === 'revoked') return <span className="text-xs text-text-tertiary">Invite withdrawn</span>

  async function answer(kind: 'accept' | 'decline') {
    setBusy(kind)
    setError(null)
    try {
      await api.post(`/me/project-invites/${inviteId}/${kind}`)
      const next: ProjectInviteStatus = kind === 'accept' ? 'accepted' : 'declined'
      setAnswered(next)
      onAnswered?.(next)
      if (kind === 'accept') window.location.href = `/projects/${projectId}`
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Something went wrong')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-col gap-1" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-2">
        <Button size={size} loading={busy === 'accept'} disabled={busy !== null} onClick={() => void answer('accept')}>
          Accept
        </Button>
        <Button
          size={size}
          variant="secondary"
          loading={busy === 'decline'}
          disabled={busy !== null}
          onClick={() => void answer('decline')}
        >
          Decline
        </Button>
      </div>
      {error && <p className="text-xs text-status-error">{error}</p>}
    </div>
  )
}
