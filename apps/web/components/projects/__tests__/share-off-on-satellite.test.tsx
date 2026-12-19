/**
 * A satellite server backs up to its primary and never shares directly.
 * The API refuses new links there; the UI must not offer them either.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const settings = vi.hoisted(() => ({ sharingEnabled: true }))
vi.mock('@/hooks/use-site-settings', () => ({
  useSiteSettings: () => settings,
}))
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue([]), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

import { ShareCreateDialog } from '../share-create-dialog'

function renderDialog() {
  return render(
    <ShareCreateDialog
      open
      onOpenChange={() => {}}
      projectId="p-1"
      currentFolderId={null}
      assets={[]}
      folders={[]}
      onShareCreated={() => {}}
    />,
  )
}

describe('share dialog on a satellite', () => {
  it('opens on a normal server', () => {
    settings.sharingEnabled = true
    renderDialog()
    expect(screen.queryByRole('dialog')).not.toBeNull()
  })

  it('shows nothing on a satellite', () => {
    settings.sharingEnabled = false
    renderDialog()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
