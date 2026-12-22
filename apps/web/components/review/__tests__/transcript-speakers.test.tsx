/** Speakers in the transcript panel: who is shown, and naming a voice. */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TranscriptPanel } from '../transcript-panel'
import type { TranscriptResponse } from '@/types'

const base: TranscriptResponse = {
  transcription_status: 'ready',
  transcription_progress: 100,
  transcription_enabled: true,
  language: 'de',
  captions_url: null,
  text: '',
  segments: [
    { id: 0, start: 0, end: 2, text: 'Wie war das?', voice: 0, speaker: 'Anna' },
    { id: 1, start: 2, end: 5, text: 'Es war gut.', voice: 1, speaker: 'Speaker 2' },
    { id: 2, start: 5, end: 8, text: 'Sehr gut.', voice: 1, speaker: 'Speaker 2' },
    { id: 3, start: 8, end: 9, text: 'Danke.', voice: 0, speaker: 'Anna' },
  ],
  voices: [
    { voice: 0, name: 'Anna', label: 'Anna' },
    { voice: 1, name: null, label: 'Speaker 2' },
  ],
  known_speakers: ['Anna', 'Ben'],
}

const panel = (
  t: Partial<TranscriptResponse> = {},
  props: Partial<React.ComponentProps<typeof TranscriptPanel>> = {},
) =>
  render(
    <TranscriptPanel
      transcript={{ ...base, ...t }}
      isLoading={false}
      currentTime={0}
      onSeek={vi.fn()}
      {...props}
    />,
  )

describe('speakers in the transcript', () => {
  it('names the speaker once per turn, not on every line', () => {
    panel()
    expect(screen.getAllByTestId('transcript-speaker').map((e) => e.textContent)).toEqual([
      'Anna',
      'Speaker 2',
      'Anna',
    ])
  })

  it('shows nothing extra for a transcript without voices', () => {
    panel({ voices: [], segments: [{ id: 0, start: 0, end: 2, text: 'Hallo.' }] })
    expect(screen.queryByTestId('transcript-speaker')).toBeNull()
    expect(screen.getByText('Hallo.')).toBeInTheDocument()
  })

  it('is plain text for somebody who cannot edit', () => {
    panel()
    expect(screen.queryByRole('button', { name: /^Name / })).toBeNull()
  })

  it('saves a typed name for the voice', async () => {
    const onNameVoice = vi.fn().mockResolvedValue(undefined)
    panel({}, { onNameVoice })
    await userEvent.click(screen.getByRole('button', { name: 'Name Speaker 2' }))
    await userEvent.type(screen.getByPlaceholderText('Name'), 'Clara{Enter}')
    expect(onNameVoice).toHaveBeenCalledWith(1, 'Clara')
  })

  it('offers the project’s names, and can take a name away', async () => {
    const onNameVoice = vi.fn().mockResolvedValue(undefined)
    panel({}, { onNameVoice })
    await userEvent.click(screen.getByRole('button', { name: 'Name Speaker 2' }))
    const names = screen.getByRole('list', { name: 'Names in this project' })
    await userEvent.click(within(names).getByRole('button', { name: 'Ben' }))
    expect(onNameVoice).toHaveBeenLastCalledWith(1, 'Ben')

    await userEvent.click(screen.getAllByRole('button', { name: 'Name Anna' })[0])
    await userEvent.click(screen.getByRole('button', { name: 'Remove name' }))
    expect(onNameVoice).toHaveBeenLastCalledWith(0, null)
  })

  it('keeps the box open and says why when saving fails', async () => {
    panel({}, { onNameVoice: vi.fn().mockRejectedValue(new Error('No permission')) })
    await userEvent.click(screen.getByRole('button', { name: 'Name Speaker 2' }))
    await userEvent.type(screen.getByPlaceholderText('Name'), 'Clara{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('No permission')
  })

  it('offers to find speakers only when the server says it can', async () => {
    const onRecogniseSpeakers = vi.fn().mockResolvedValue(undefined)
    const { unmount } = panel({}, { onRecogniseSpeakers })
    expect(screen.queryByRole('button', { name: 'Find speakers' })).toBeNull()
    unmount()
    panel({ can_recognise_speakers: true, voices: [] }, { onRecogniseSpeakers })
    await userEvent.click(screen.getByRole('button', { name: 'Find speakers' }))
    expect(onRecogniseSpeakers).toHaveBeenCalled()
  })
})

describe('a transcript that is being made again', () => {
  it.each(['processing', 'failed', 'not_started'] as const)(
    'stays readable while the status is %s',
    (status) => {
      panel({ transcription_status: status, transcription_progress: 40 })
      expect(screen.getByText('Wie war das?')).toBeInTheDocument()
      expect(screen.queryByRole('progressbar')).toBeNull()
      expect(screen.queryByText('Transcription failed')).toBeNull()
    },
  )

  it('says that it is updating', () => {
    panel({ transcription_status: 'processing', transcription_progress: 40 })
    expect(screen.getByText(/Updating this transcript… 40%/)).toBeInTheDocument()
  })
})
