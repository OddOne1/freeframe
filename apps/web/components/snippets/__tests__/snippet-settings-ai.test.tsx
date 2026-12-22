import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { snippetApi } from '@/lib/snippet-api'
import type { SnippetSettings } from '@/types'
import { SnippetSettingsDialog } from '../snippet-settings-dialog'

vi.mock('@/hooks/use-folders', () => ({ useFolders: () => ({ tree: [] }) }))

// Radix Select measures itself; jsdom has no ResizeObserver.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)

const base: SnippetSettings = {
  enabled: true,
  source_folder_id: null,
  export_retention_days: 30,
  export_aspect: '9:16',
  caption_font: null,
}

function open(settings: SnippetSettings) {
  render(
    <SnippetSettingsDialog projectId="p" open onOpenChange={() => {}} settings={settings} onSaved={() => {}} />,
  )
}

describe('AI clip picking in the settings dialog', () => {
  const patch = vi.spyOn(snippetApi, 'patchSettings')
  beforeEach(() => {
    patch.mockReset()
    patch.mockResolvedValue(base)
  })

  it('is absent, and not saved, on a server without the local AI', async () => {
    open({ ...base, ai_available: false })
    expect(screen.queryByRole('switch', { name: 'AI clip picking' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patch).toHaveBeenCalled())
    expect(patch.mock.calls[0][1]).not.toHaveProperty('ai_judge')
  })

  it('shows the directions once switched on and saves both', async () => {
    open({ ...base, ai_available: true, ai_judge: false, clip_directions: null })
    expect(screen.queryByLabelText('Clip directions')).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: 'AI clip picking' }))
    fireEvent.change(screen.getByLabelText('Clip directions'), { target: { value: 'Only comebacks' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(patch.mock.calls[0]?.[1]).toMatchObject({ ai_judge: true, clip_directions: 'Only comebacks' }),
    )
  })
})
