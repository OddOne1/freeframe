/**
 * The closed clip card's quote scrolls inside its box (fade only while more
 * is below), and its Out group is the mirror image of In, flush right.
 * jsdom has no layout, so the quote box's scroll sizes are set by hand; the
 * real behaviour was checked in a browser.
 */
import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SnippetClip } from '@/types'
import { createPlayerGroup } from '@/lib/snippet-card'

vi.mock('@/lib/snippet-api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/snippet-api')>()
  return {
    ...actual,
    snippetFetcher: () => new Promise(() => {}),
    snippetApi: { ...actual.snippetApi, patchSnippet: vi.fn(), transcript: vi.fn(), createExport: vi.fn() },
  }
})

import { ClipCard, QUOTE_FADE_CLASS } from '../clip-card'

const LONG_QUOTE = Array.from({ length: 220 }, (_, i) => `word${i}`).join(' ')

const base: SnippetClip = {
  id: 'snip-1',
  kind: 'snippet',
  asset_id: 'asset-1',
  asset_name: 'interview.mov',
  media_file_id: 'mf-1',
  speaker: null,
  start_ms: 1000,
  end_ms: 9000,
  duration_ms: 8000,
  title: 'A clip',
  quote: LONG_QUOTE,
  topics: [],
  quality_score: 0.8,
  viral_score: null,
  source: 'import',
  generator: null,
  status: 'suggested',
  user_edited: false,
  stream_url: 'https://example.test/master.m3u8',
  thumbnail_url: 'https://example.test/thumb.jpg',
} as SnippetClip

function Harness({
  clip = base,
  initiallyOpen = false,
  onToggle,
}: {
  clip?: SnippetClip
  initiallyOpen?: boolean
  onToggle?: (k: string) => void
}) {
  const [open, setOpen] = React.useState<string | null>(initiallyOpen ? 'k1' : null)
  const [group] = React.useState(createPlayerGroup)
  return (
    <ClipCard
      cardKey="k1"
      clip={clip}
      projectId="p1"
      canEdit
      speakers={[]}
      activeTopics={[]}
      active={false}
      expanded={open === 'k1'}
      group={group}
      onTopic={() => {}}
      onToggleExpand={(k) => {
        onToggle?.(k)
        setOpen((cur) => (cur === k ? null : k))
      }}
      onSaved={() => {}}
      onTracksChanged={() => {}}
      register={() => () => {}}
    />
  )
}

const FADE = QUOTE_FADE_CLASS.split(' ')
const hasFade = (el: Element) => FADE.every((c) => el.classList.contains(c))
const classes = (el: Element) => el.className.split(/\s+/)

/** The quote box's sizes: jsdom lays nothing out. `content` is the text's height. */
let sizes = { content: 0, box: 0 }
const isQuoteBox = (el: Element) => (el as HTMLElement).dataset?.testid === 'clip-quote-scroll'
beforeEach(() => {
  sizes = { content: 0, box: 0 }
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return isQuoteBox(this) ? sizes.content : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return isQuoteBox(this) ? sizes.box : 0
  })
})
afterEach(() => vi.restoreAllMocks())

/** jsdom keeps scrollTop at 0; give the box one that holds a value. */
function scrollTo(el: HTMLElement, top: number) {
  Object.defineProperty(el, 'scrollTop', { configurable: true, value: top, writable: true })
  fireEvent.scroll(el)
}

describe('closed card quote', () => {
  it('scrolls inside its box, keyboard reachable, without moving the page at its ends', () => {
    sizes = { content: 600, box: 100 }
    render(<Harness />)
    const quote = screen.getByRole('region', { name: 'Clip quote' })
    expect(quote).toHaveTextContent('word219')
    expect(classes(quote)).toEqual(expect.arrayContaining(['overflow-y-auto', 'overscroll-contain']))
    expect(quote).toHaveAttribute('tabindex', '0')
    expect(quote).toHaveAttribute('data-overflowing', 'true')
  })

  it('fades the bottom only while more is below', () => {
    sizes = { content: 600, box: 100 }
    render(<Harness />)
    const quote = screen.getByRole('region', { name: 'Clip quote' })
    expect(hasFade(quote)).toBe(true)
    scrollTo(quote, 250)
    expect(hasFade(quote)).toBe(true)
    scrollTo(quote, 500)
    expect(hasFade(quote)).toBe(false)
    // Back up: more below again.
    scrollTo(quote, 499 - 10)
    expect(hasFade(quote)).toBe(true)
  })

  it('shows no fade, no scrollbar state and no tab stop when the text fits', () => {
    sizes = { content: 60, box: 100 }
    render(<Harness clip={{ ...base, quote: 'Short.' }} />)
    const quote = screen.getByRole('region', { name: 'Clip quote' })
    expect(hasFade(quote)).toBe(false)
    expect(quote).not.toHaveAttribute('tabindex')
    expect(quote).not.toHaveAttribute('data-overflowing')
  })

  it('scrolling, clicking or keying inside it does not open the card', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    sizes = { content: 600, box: 100 }
    render(<Harness onToggle={onToggle} />)
    const quote = screen.getByRole('region', { name: 'Clip quote' })
    scrollTo(quote, 200)
    fireEvent.wheel(quote, { deltaY: 120 })
    await user.click(quote)
    await user.keyboard('{ArrowDown}{PageDown}')
    expect(onToggle).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Expand clip' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('complementary', { name: 'Transcript' })).toBeNull()
  })

  it('does not change the card’s layout: the box is placed over its slot beside the frame', () => {
    sizes = { content: 600, box: 100 }
    render(<Harness />)
    const box = screen.getByTestId('clip-quote')
    expect(classes(box)).toEqual(expect.arrayContaining(['relative', 'min-h-0', 'flex-1']))
    expect(classes(screen.getByRole('region', { name: 'Clip quote' }))).toEqual(
      expect.arrayContaining(['clip-wide:absolute', 'clip-wide:inset-0', 'max-h-[4.5em]']),
    )
  })
})

describe('closed card in/out', () => {
  /** The group's parts left to right: buttons by name, the field, the label. */
  const order = (group: HTMLElement) =>
    Array.from(group.children).map((el) =>
      el.tagName === 'INPUT' ? 'field' : el.getAttribute('aria-label') ?? el.textContent,
    )

  it('keeps In at the left: In, −, time, +', () => {
    render(<Harness />)
    expect(order(screen.getByTestId('edge-inline-in'))).toEqual([
      'In',
      'In minus 0.1 seconds',
      'field',
      'In plus 0.1 seconds',
    ])
  })

  it('mirrors Out and puts it flush right: +, time, −, Out', () => {
    render(<Harness />)
    const row = screen.getByTestId('clip-inout')
    const out = screen.getByTestId('clip-inout-out')
    expect(out.parentElement).toBe(row)
    expect(row.lastElementChild).toBe(out)
    // Pushed to the right edge, and allowed to wrap below In (never overlap).
    expect(classes(row)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'justify-between']))
    expect(classes(out)).toContain('ml-auto')
    expect(order(within(out).getByTestId('edge-inline-out'))).toEqual([
      'Out plus 0.1 seconds',
      'field',
      'Out minus 0.1 seconds',
      'Out',
    ])
  })

  it('mirrored buttons still do what they say', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const out = screen.getByTestId('clip-inout-out')
    await user.click(within(out).getByRole('button', { name: 'Out plus 0.1 seconds' }))
    expect(within(out).getByRole('textbox', { name: /^Out point/ })).toHaveValue('0:09.1')
    await user.click(within(out).getByRole('button', { name: 'Out minus 0.1 seconds' }))
    await user.click(within(out).getByRole('button', { name: 'Out minus 0.1 seconds' }))
    expect(within(out).getByRole('textbox', { name: /^Out point/ })).toHaveValue('0:08.9')
  })

  it('leaves the opened card’s trim row as it was', () => {
    render(<Harness initiallyOpen />)
    expect(screen.queryByTestId('clip-inout')).toBeNull()
    expect(screen.queryByTestId('edge-inline-out')).toBeNull()
    const trim = screen.getByTestId('clip-trim')
    expect(classes(trim)).toEqual(
      expect.arrayContaining(['flex', 'flex-wrap', 'items-center', 'justify-between', 'gap-x-3', 'gap-y-1.5']),
    )
    const outEditor = within(trim).getByTestId('edge-editor-out')
    expect(outEditor.parentElement).toHaveClass('ml-auto')
    expect(within(outEditor).getAllByRole('button').map((b) => b.textContent)).toEqual(['+1s', '+.1', '−.1', '−1s'])
    expect(within(trim).getByTestId('edge-editor-in')).toBeInTheDocument()
    // The opened card has no quote box.
    expect(screen.queryByRole('region', { name: 'Clip quote' })).toBeNull()
  })
})
