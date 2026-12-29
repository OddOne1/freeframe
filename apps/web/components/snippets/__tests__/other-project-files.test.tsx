import { render, screen } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'
import { OtherProjectFiles } from '../other-project-files'

const fetcher = vi.hoisted(() => vi.fn())
vi.mock('@/lib/snippet-api', async (load) => ({
  ...(await load<typeof import('@/lib/snippet-api')>()),
  snippetFetcher: fetcher,
}))

const show = (query = { q: 'lava' }) =>
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <OtherProjectFiles projectId="p1" query={{ ...query, sort: 'viral', group: 'topic', page_size: 24 }} />
    </SWRConfig>,
  )

describe('OtherProjectFiles', () => {
  it('lists each hit with a link that opens the file at that moment', async () => {
    fetcher.mockResolvedValue({
      more: true,
      items: [{ id: 'm1', asset_id: 'a1', asset_name: 'Meeting.mp4', start_ms: 3_725_500,
                quote: 'The volcano erupted.', speaker: { id: 's', name: 'Ben' }, match: 'meaning' }],
    })
    show()
    const link = await screen.findByRole('link')
    expect(link).toHaveAttribute('href', '/projects/p1/assets/a1?t=3725.5')
    expect(link).toHaveTextContent('Meeting.mp41:02:05BenClose in meaning')
    expect(screen.getByText(/Showing the best 1/)).toBeInTheDocument()
    // Sorting, grouping and paging belong to the clips above, not to this list.
    expect(fetcher).toHaveBeenCalledWith('/projects/p1/snippet/search/other?q=lava')
  })

  it('shows nothing when there is nothing', async () => {
    fetcher.mockResolvedValue({ items: [], more: false })
    const { container } = show()
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
