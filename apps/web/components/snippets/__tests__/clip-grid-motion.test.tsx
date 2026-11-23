/**
 * Opening and closing a clip card animates (clip-grid-motion.ts) and never
 * scrolls.
 *
 * The plan: for a card in any column of a 2- or 3-column grid, the opened
 * card grows (or shrinks) continuously, in small steps, without ever
 * overlapping another card. The runner: it falls back to an instant change
 * without View Transitions or with reduced motion. The page (answered by the
 * dev fixtures, lib/snippet-fixtures.ts): opening a card in the first,
 * middle or last column scrolls nothing, and saving, approving, rejecting,
 * trimming, renaming and the display settings never start the animation.
 */
import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '@/types'
import { expandedRowOrder } from '../clip-grid'
import { CLIP_VT_ATTR, animateClipLayout, planClipMotion, type Box } from '../clip-grid-motion'

const PROJECT_ID = 'p1'
const USER_ID = 'u1'

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: PROJECT_ID }),
  usePathname: () => `/projects/${PROJECT_ID}/snippets`,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
}))

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return { ...actual, api: { ...actual.api, get: vi.fn() } }
})

// ── The plan ─────────────────────────────────────────────────────────────

const CARD_W = 500
const CARD_H = 400
const OPEN_H = 900
const GAP = 16

/** Where CSS grid's plain row flow puts each card, as boxes. */
function layout(order: string[], expanded: string | null, columns: number): Map<string, Box> {
  const full = columns * CARD_W + (columns - 1) * GAP
  const boxes = new Map<string, Box>()
  let y = 0
  let col = 0
  for (const key of order) {
    if (key === expanded && columns > 1) {
      if (col !== 0) {
        y += CARD_H + GAP
        col = 0
      }
      boxes.set(key, { x: 0, y, w: full, h: OPEN_H })
      y += OPEN_H + GAP
      continue
    }
    boxes.set(key, { x: col * (CARD_W + GAP), y, w: CARD_W, h: CARD_H })
    if (++col === columns) {
      col = 0
      y += CARD_H + GAP
    }
  }
  return boxes
}

const KEYS = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']
const overlaps = (a: Box, b: Box) =>
  Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0.5 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.5

function check(plan: Map<string, Box[]>, key: string, from: Box, to: Box) {
  // The others glide too: no step larger than their ease curve gives (its
  // steepest point covers about 30% of the way in one step of 24), so
  // nothing is pushed in a jump.
  for (const [other, path] of Array.from(plan)) {
    if (other === key) continue
    const dx = Math.abs(path[path.length - 1].x - path[0].x)
    const dy = Math.abs(path[path.length - 1].y - path[0].y)
    for (let i = 1; i < path.length; i++) {
      expect(Math.abs(path[i].x - path[i - 1].x), `${other} x at step ${i}`).toBeLessThanOrEqual(dx * 0.32 + 1e-9)
      expect(Math.abs(path[i].y - path[i - 1].y), `${other} y at step ${i}`).toBeLessThanOrEqual(dy * 0.32 + 1e-9)
    }
  }
  const boxes = plan.get(key)!
  expect(boxes[0]).toEqual(from)
  for (const [k, v] of Object.entries(to)) expect(boxes[boxes.length - 1][k as keyof Box]).toBeCloseTo(v, 6)
  const dh = to.h - from.h
  const dw = to.w - from.w
  for (let i = 1; i < boxes.length; i++) {
    // Continuous and in one direction: no step back, none over 15% of the change.
    const sh = boxes[i].h - boxes[i - 1].h
    const sw = boxes[i].w - boxes[i - 1].w
    expect(sh * Math.sign(dh)).toBeGreaterThanOrEqual(-1e-9)
    expect(sw * Math.sign(dw)).toBeGreaterThanOrEqual(-1e-9)
    expect(Math.abs(sh)).toBeLessThanOrEqual(Math.abs(dh) * 0.15)
    // Never crossing another card, at any moment.
    for (const [other, path] of Array.from(plan)) if (other !== key) expect(overlaps(boxes[i], path[i]), `${other} at step ${i}`).toBe(false)
  }
}

describe('planClipMotion', () => {
  for (const columns of [2, 3]) {
    for (let index = 0; index < columns; index++) {
      const key = KEYS[columns + index] // second row: there are cards above and below
      const where = index === 0 ? 'first' : index === columns - 1 ? 'last' : 'middle'
      it(`opens and closes a card in the ${where} of ${columns} columns without crossing another card`, () => {
        const closed = layout(KEYS, null, columns)
        const open = layout(expandedRowOrder(KEYS, KEYS.indexOf(key), columns), key, columns)
        check(planClipMotion(closed, open, GAP), key, closed.get(key)!, open.get(key)!)
        check(planClipMotion(open, closed, GAP), key, open.get(key)!, closed.get(key)!)
      })
    }
  }

  it('leaves cards that do not move where they are', () => {
    const closed = layout(KEYS, null, 2)
    const open = layout(KEYS, 'c2', 2)
    const plan = planClipMotion(closed, open, GAP)
    for (const box of plan.get('c0')!) expect(box).toEqual(closed.get('c0'))
  })
})

// ── The runner ───────────────────────────────────────────────────────────

interface FakeTransition {
  updateCallbackDone: Promise<void>
  ready: Promise<void>
  finished: Promise<void>
  skipTransition(): void
}

/** document.startViewTransition, calling the update a tick later as browsers do. */
function stubViewTransitions() {
  const start = vi.fn((update: () => void): FakeTransition => {
    const done = Promise.resolve().then(update)
    return { updateCallbackDone: done, ready: done, finished: done, skipTransition() {} }
  })
  Object.defineProperty(document, 'startViewTransition', { value: start, configurable: true, writable: true })
  return start
}

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: reduce && query.includes('prefers-reduced-motion: reduce'),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    })),
  )
}

afterEach(() => {
  delete (document as { startViewTransition?: unknown }).startViewTransition
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('animateClipLayout', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div><article data-clip-key="a"></article><article data-clip-key="b"></article></div>'
  })
  afterEach(() => {
    document.body.replaceChildren()
  })

  it('applies the change at once when the browser has no View Transitions', () => {
    const update = vi.fn()
    animateClipLayout(update)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('applies the change at once, without a transition, with reduced motion', () => {
    stubReducedMotion(true)
    const start = stubViewTransitions()
    const update = vi.fn()
    animateClipLayout(update)
    expect(update).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
  })

  it('runs the change inside a View Transition with the cards named, and cleans up after', async () => {
    const start = stubViewTransitions()
    const names: string[] = []
    const update = vi.fn(() => {
      names.push(...Array.from(document.querySelectorAll<HTMLElement>('[data-clip-key]'), (el) => el.style.viewTransitionName))
      expect(document.documentElement.hasAttribute(CLIP_VT_ATTR)).toBe(true)
    })
    animateClipLayout(update)
    expect(start).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    expect(names).toEqual(['clip-vt-0', 'clip-vt-1'])
    await waitFor(() => expect(document.documentElement.hasAttribute(CLIP_VT_ATTR)).toBe(false))
    expect(document.querySelectorAll<HTMLElement>('[data-clip-key]')[0].style.viewTransitionName).toBe('')
    expect(document.getElementById('clip-vt-style')).toBeNull()
  })

  it('still applies the change if starting the transition throws', () => {
    Object.defineProperty(document, 'startViewTransition', {
      value: () => {
        throw new Error('no')
      },
      configurable: true,
    })
    const update = vi.fn()
    animateClipLayout(update)
    expect(update).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(CLIP_VT_ATTR)).toBe(false)
  })
})

// ── The page ─────────────────────────────────────────────────────────────

async function renderPage() {
  const Page = (await import('@/app/(dashboard)/projects/[id]/snippets/page')).default
  const utils = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Page />
    </SWRConfig>,
  )
  // The fixtures answer after 250 ms; the owner's tabs come with the members list.
  await screen.findAllByRole('article', {}, { timeout: 3000 })
  await screen.findByRole('tablist', { name: 'SocialSnippet views' }, { timeout: 3000 })
  return utils
}

const order = () =>
  Array.from(document.querySelector('[data-clip-grid]')!.querySelectorAll<HTMLElement>(':scope > [data-clip-key]')).map(
    (el) => el.dataset.clipKey!,
  )
const cardOf = (key: string) => document.querySelector<HTMLElement>(`[data-clip-key="${CSS.escape(key)}"]`)!
const isOpen = (key: string) => cardOf(key).className.includes('col-span-full')

describe('the snippets page', () => {
  let scrollIntoView: ReturnType<typeof vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>>
  let scrollTo: ReturnType<typeof vi.fn>
  let elementScrollTo: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.stubEnv('NEXT_PUBLIC_SNIPPET_FIXTURES', '1')
    window.localStorage.clear()
    const { useAuthStore } = await import('@/stores/auth-store')
    const { useSnippetViewStore } = await import('@/stores/snippet-view-store')
    useSnippetViewStore.setState({ clipGridSize: 'small', clipTextSize: 'normal' })
    useAuthStore.setState({ user: { id: USER_ID, role: 'user' } as User, isSuperAdmin: false })
    const { api } = await import('@/lib/api')
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path === `/projects/${PROJECT_ID}/members`) return [{ user_id: USER_ID, role: 'owner' }]
      if (path === `/projects/${PROJECT_ID}`) return { id: PROJECT_ID, name: 'Demo' }
      throw new Error(`unexpected GET ${path}`)
    })
    // Three columns, as a wide window gives the Small grid.
    const real = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) =>
      el.hasAttribute('data-clip-grid') ? ({ gridTemplateColumns: '520px 520px 520px' } as CSSStyleDeclaration) : real(el, pseudo),
    )
    scrollIntoView = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>()
    Element.prototype.scrollIntoView = scrollIntoView
    elementScrollTo = vi.fn()
    Element.prototype.scrollTo = elementScrollTo as typeof Element.prototype.scrollTo
    scrollTo = vi.fn()
    vi.stubGlobal('scrollTo', scrollTo)
    window.scrollY = 240 as never
  })

  for (const [where, index] of [
    ['first', 0],
    ['middle', 1],
    ['last', 2],
  ] as const) {
    it(`opening and closing a card in the ${where} column scrolls nothing`, async () => {
      const start = stubViewTransitions()
      const user = userEvent.setup()
      await renderPage()
      const keys = order()
      const key = keys[index]
      await user.click(within(cardOf(key)).getByRole('button', { name: 'Expand clip' }))
      await waitFor(() => expect(isOpen(key)).toBe(true))
      // Opened in place: first in its row, its row-mates after it.
      expect(order()).toEqual(expandedRowOrder(keys, index, 3))
      await user.click(within(cardOf(key)).getByRole('button', { name: 'Collapse clip' }))
      await waitFor(() => expect(isOpen(key)).toBe(false))
      expect(order()).toEqual(keys)

      expect(start).toHaveBeenCalledTimes(2)
      expect(window.scrollY).toBe(240)
      expect(scrollIntoView).not.toHaveBeenCalled()
      expect(scrollTo).not.toHaveBeenCalled()
      expect(elementScrollTo).not.toHaveBeenCalled()
      // And the browser's scroll anchoring cannot move the page either.
      expect(screen.getByTestId('clips-view').className).toContain('[overflow-anchor:none]')
    })
  }

  it('opens in place at once, without a transition, with reduced motion', async () => {
    stubReducedMotion(true)
    const start = stubViewTransitions()
    const user = userEvent.setup()
    await renderPage()
    const keys = order()
    await user.click(within(cardOf(keys[2])).getByRole('button', { name: 'Expand clip' }))
    // No waiting: the change is already there.
    expect(isOpen(keys[2])).toBe(true)
    expect(order()).toEqual([keys[2], keys[0], keys[1], ...keys.slice(3)])
    expect(start).not.toHaveBeenCalled()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('opens in place without View Transitions too', async () => {
    const user = userEvent.setup()
    await renderPage()
    const keys = order()
    await user.click(within(cardOf(keys[1])).getByRole('button', { name: 'Expand clip' }))
    expect(isOpen(keys[1])).toBe(true)
    expect(order()).toEqual([keys[1], keys[0], ...keys.slice(2)])
  })

  it('approving, rejecting, trimming, renaming and the display settings never start the animation', async () => {
    const start = stubViewTransitions()
    const user = userEvent.setup()
    await renderPage()
    // A card the owner can review (the audio-only fixture has no review buttons).
    // Preferably one not first in its row, so opening it moves cards.
    const reviewable = order().filter((k) => within(cardOf(k)).queryByRole('button', { name: 'Approve' }))
    const key = reviewable.find((k) => order().indexOf(k) % 3 !== 0) ?? reviewable[0]
    await user.click(within(cardOf(key)).getByRole('button', { name: 'Expand clip' }))
    await waitFor(() => expect(isOpen(key)).toBe(true))
    start.mockClear()
    const opened = order()

    const card = () => cardOf(key)
    await user.click(within(card()).getByRole('button', { name: 'Approve' }))
    await user.click(within(card()).getByRole('button', { name: 'Undo approve' }))
    await user.click(within(card()).getByRole('button', { name: 'Reject' }))
    await user.click(within(card()).getByRole('button', { name: 'Undo reject' }))
    await user.click(within(card()).getAllByRole('button', { name: /^In plus 0\.1 seconds$/ })[0])
    await user.click(within(card()).getByRole('button', { name: 'Rename clip' }))
    const title = within(card()).getByRole('textbox', { name: 'Clip title' })
    await user.clear(title)
    await user.type(title, 'A new title{Enter}')
    await waitFor(() => expect(within(card()).getByText('A new title')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Large text' }))
    await user.click(screen.getByRole('button', { name: 'Normal text' }))

    expect(start).not.toHaveBeenCalled()
    expect(isOpen(key)).toBe(true)
    expect(order()).toEqual(opened)
    expect(document.documentElement.hasAttribute(CLIP_VT_ATTR)).toBe(false)

    // The grid size changes the column count, so the order follows it, still
    // without the open/close animation.
    await user.click(screen.getByRole('button', { name: 'Large grid' }))
    await user.click(screen.getByRole('button', { name: 'Small grid' }))
    expect(start).not.toHaveBeenCalled()
    expect(isOpen(key)).toBe(true)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})
