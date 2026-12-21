'use client'

import * as React from 'react'
import { useParams } from 'next/navigation'
import { FolderPlus } from 'lucide-react'
import { api } from '@/lib/api'
import { usePageTitle } from '@/hooks/use-page-title'
import { ProjectInviteActions } from '@/components/projects/project-invite-actions'
import type { ProjectInvite } from '@/types'

/**
 * Where the invite email's "Review invite" button lands. Signed-out users
 * are sent through login and back here by the middleware.
 */
export default function ProjectInvitePage() {
  usePageTitle('Project invite')
  const params = useParams()
  const inviteId = String(params.id)
  const [invite, setInvite] = React.useState<ProjectInvite | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    api
      .get<ProjectInvite>(`/me/project-invites/${inviteId}`)
      .then((inv) => { if (!cancelled) setInvite(inv) })
      .catch(() => {
        if (!cancelled) {
          setError(
            "This invite doesn't exist, the project was deleted, or it was sent to a different account.",
          )
        }
      })
    return () => { cancelled = true }
  }, [inviteId])

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border border-border bg-bg-secondary p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-lg bg-accent/20 flex items-center justify-center">
            <FolderPlus className="h-4 w-4 text-accent" />
          </div>
          <h1 className="text-base font-semibold text-text-primary">Project invite</h1>
        </div>

        {error && <p className="text-sm text-text-secondary">{error}</p>}
        {!error && !invite && <div className="h-16 animate-pulse rounded-lg bg-bg-tertiary" />}

        {invite && (
          <>
            <p className="text-sm text-text-primary">
              <strong>{invite.invited_by_name || 'Someone'}</strong> invited you to{' '}
              <strong>{invite.project_name || 'a project'}</strong> as <strong>{invite.role}</strong>.
            </p>
            {invite.message && (
              <p className="whitespace-pre-wrap border-l-2 border-border pl-3 text-sm text-text-secondary">
                {invite.message}
              </p>
            )}
            <ProjectInviteActions
              inviteId={invite.id}
              projectId={invite.project_id}
              status={invite.status}
              size="md"
            />
          </>
        )}
      </div>
    </div>
  )
}
