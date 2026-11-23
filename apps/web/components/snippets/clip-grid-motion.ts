/**
 * Opening and closing a clip card, animated.
 *
 * The opened card grows from its closed rectangle to its opened one (and
 * shrinks back), and the other cards move out of its way at the same time
 * without ever crossing it. This is a same-document View Transition with
 * choreography of our own: every card on screen gets a
 * `view-transition-name`, the browser snapshots the grid before and after
 * the change, and each card's `::view-transition-group` follows keyframes
 * planned here (planClipMotion) instead of the browser's straight-line
 * default, which would slide a row-mate right across the growing card.
 *
 * Why a View Transition and not FLIP: FLIP can move the other cards, but the
 * opened card swaps its whole layout (closed: frame beside the text; opened:
 * player and transcript), and only the transition's snapshots give a real
 * cross-fade between the two. The snapshots are drawn at their own size,
 * anchored top left and clipped by the growing box, so text is never
 * stretched.
 *
 * The plan, for opening: the cards that have to move (the row-mates and
 * everything below) first slide down, ahead of the opened card's growing
 * bottom edge, then sideways into their places; once its row is clear the
 * opened card widens across it. Closing is the same played backwards: it
 * narrows first, then the others slide back up behind its bottom edge.
 *
 * Nothing here scrolls. Without the API (older browsers) or with reduced
 * motion, the change is applied at once.
 */

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Duration of the whole open or close. */
export const CLIP_MOTION_MS = 340
/** Keyframes per card: one every ~13 ms, finer than a 60 Hz frame. */
export const CLIP_MOTION_STEPS = 24
/** Opening: the other cards move down first, then sideways, in these spans. */
const DOWN: [number, number] = [0, 0.42]
const ACROSS: [number, number] = [0.42, 0.82]
/** Opening: the opened card widens across its row in this span, once the row is clear. */
const WIDEN: [number, number] = [0.47, 1]

/** Cubic ease-in-out: symmetric, so closing is opening played backwards. */
export function easeInOut(x: number): number {
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x)
const span = (t: number, from: number, to: number) => clamp01((t - from) / (to - from))
const lerp = (a: number, b: number, p: number) => a + (b - a) * p
const changed = (a: number, b: number) => Math.abs(a - b) > 0.5

function overlaps(a: Box, b: Box): boolean {
  return (
    Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0.5 &&
    Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.5
  )
}

/**
 * Each card's box at CLIP_MOTION_STEPS + 1 evenly spaced moments, from
 * `before` to `after` (both in the same coordinates). A card whose size
 * changes is a resizing card (the one opening or closing); the rest only
 * move. Cards missing from either map are left out.
 *
 * Opening: the opened card grows downward over the whole time. The others
 * first move straight down (ahead of its bottom edge: they move faster than
 * it grows), then sideways into their places, all below where it ends. Only
 * then, with its row clear, does it widen across it. Closing plays the same
 * plan backwards, so it holds the same guarantees.
 */
export function planClipMotion(
  before: ReadonlyMap<string, Box>,
  after: ReadonlyMap<string, Box>,
  gap = 16,
  steps = CLIP_MOTION_STEPS,
): Map<string, Box[]> {
  const names = Array.from(before.keys()).filter((n) => after.has(n))
  const isResizing = (n: string) => {
    const a = before.get(n)!
    const b = after.get(n)!
    return changed(a.w, b.w) || changed(a.h, b.h)
  }
  const area = (b: Box) => b.w * b.h
  const opening = names.some((n) => isResizing(n) && area(after.get(n)!) > area(before.get(n)!))
  // Closing is opening backwards: plan from `after` to `before`, then reverse.
  const from = opening ? before : after
  const to = opening ? after : before
  const resizing = names.filter(isResizing)

  const resizedAt = (n: string, t: number): Box => {
    const a = from.get(n)!
    const b = to.get(n)!
    const grows = area(b) > area(a)
    const pv = easeInOut(t)
    // A card closing while another opens narrows first, as it does when closing alone.
    const ph = easeInOut(grows ? span(t, WIDEN[0], WIDEN[1]) : span(t, 0, 1 - WIDEN[0]))
    const left = lerp(a.x, b.x, ph)
    const right = lerp(a.x + a.w, b.x + b.w, ph)
    const top = lerp(a.y, b.y, pv)
    const bottom = lerp(a.y + a.h, b.y + b.h, pv)
    return { x: left, y: top, w: right - left, h: bottom - top }
  }
  const movedAt = (n: string, t: number): Box => {
    const a = from.get(n)!
    const b = to.get(n)!
    const py = easeInOut(span(t, DOWN[0], DOWN[1]))
    const px = easeInOut(span(t, ACROSS[0], ACROSS[1]))
    return { x: lerp(a.x, b.x, px), y: lerp(a.y, b.y, py), w: lerp(a.w, b.w, px), h: lerp(a.h, b.h, py) }
  }

  const plan = new Map<string, Box[]>()
  names.forEach((n) => plan.set(n, []))
  for (let i = 0; i <= steps; i++) {
    const t = opening ? i / steps : 1 - i / steps
    const growing = resizing.map((n) => ({ n, box: resizedAt(n, t), end: to.get(n)! }))
    growing.forEach((g) => plan.get(g.n)!.push(g.box))
    for (const n of names) {
      if (resizing.includes(n)) continue
      const box = movedAt(n, t)
      // A safety net, not the choreography: the timing above already keeps
      // the others clear. Should a card still touch a resizing one, it waits
      // just past that card's edge on the side where it ends up.
      for (const g of growing) {
        if (!overlaps(box, g.box)) continue
        const end = to.get(n)!
        if (end.y >= g.end.y + g.end.h - 0.5) box.y = g.box.y + g.box.h + gap
        else if (end.y + end.h <= g.end.y + 0.5) box.y = g.box.y - gap - box.h
      }
      plan.get(n)!.push(box)
    }
  }
  return plan
}

// ── Running it ─────────────────────────────────────────────────────────────

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

interface ViewTransitionLike {
  finished: Promise<unknown>
  ready: Promise<unknown>
  updateCallbackDone: Promise<unknown>
  skipTransition(): void
}
type StartViewTransition = (update: () => void) => ViewTransitionLike

function startViewTransitionOf(doc: Document): StartViewTransition | null {
  const fn = (doc as Document & { startViewTransition?: unknown }).startViewTransition
  return typeof fn === 'function' ? (fn as StartViewTransition).bind(doc) : null
}

const NAME_PREFIX = 'clip-vt-'
const STYLE_ID = 'clip-vt-style'
/** Set on <html> while a card transition runs. */
export const CLIP_VT_ATTR = 'data-clip-vt'

let active: ViewTransitionLike | null = null
let generation = 0

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if (oy === 'auto' || oy === 'scroll') return p
  }
  return null
}

/** The visible part of the scroll area, in viewport coordinates. */
function visibleArea(scroller: HTMLElement | null) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const r = scroller?.getBoundingClientRect()
  return {
    top: Math.max(0, r?.top ?? 0),
    left: Math.max(0, r?.left ?? 0),
    bottom: Math.min(vh, r?.bottom ?? vh),
    right: Math.min(vw, r?.right ?? vw),
  }
}

const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.top, w: r.width, h: r.height }
}
const px = (n: number) => `${Math.round(n * 100) / 100}px`

function clearNames() {
  document.querySelectorAll<HTMLElement>('[data-clip-key]').forEach((el) => {
    if (el.style.viewTransitionName.startsWith(NAME_PREFIX)) el.style.viewTransitionName = ''
  })
}

/** The keyframes and snapshot styles for one transition. */
function transitionCss(
  plan: Map<string, Box[]>,
  els: Map<string, HTMLElement>,
  before: Map<string, Box>,
  after: Map<string, Box>,
  area: ReturnType<typeof visibleArea>,
): string {
  const ms = `${CLIP_MOTION_MS}ms`
  const css: string[] = [
    // Only the cards take part: the rest of the page stays live underneath,
    // the snapshots stay inside the scroll area (not over the header), and
    // clicks go through to the page.
    `::view-transition{pointer-events:none;clip-path:inset(${px(area.top)} ${px(window.innerWidth - area.right)} ${px(window.innerHeight - area.bottom)} ${px(area.left)})}`,
    `@keyframes ${NAME_PREFIX}fade-out-early{0%{opacity:1}45%{opacity:0}100%{opacity:0}}`,
    `@keyframes ${NAME_PREFIX}fade-in-late{0%{opacity:0}15%{opacity:0}65%{opacity:1}100%{opacity:1}}`,
    `@keyframes ${NAME_PREFIX}fade-out-late{0%{opacity:1}35%{opacity:1}85%{opacity:0}100%{opacity:0}}`,
    `@keyframes ${NAME_PREFIX}fade-in-end{0%{opacity:0}55%{opacity:0}100%{opacity:1}}`,
  ]
  plan.forEach((boxes, name) => {
    const frames = boxes
      .map(
        (b, i) =>
          `${Math.round((i / (boxes.length - 1)) * 10000) / 100}%{transform:translate(${px(b.x)},${px(b.y)});width:${px(b.w)};height:${px(b.h)}}`,
      )
      .join('')
    css.push(`@keyframes ${name}{${frames}}`)
    css.push(`::view-transition-group(${name}){animation:${name} ${ms} linear both}`)
    const a = before.get(name)!
    const b = after.get(name)!
    const resized = changed(a.w, b.w) || changed(a.h, b.h)
    if (!resized) {
      // Only moving: its new snapshot alone, at its own size. Nothing fades.
      css.push(`::view-transition-old(${name}){animation:none;opacity:0}`)
      css.push(
        `::view-transition-new(${name}){animation:none;opacity:1;inset:0 auto auto 0;width:${px(b.w)};height:${px(b.h)}}`,
      )
      return
    }
    // Opening or closing: the box is drawn here, with the card's own
    // background, border and corners, and the two snapshots cross-fade
    // inside it at their real size, clipped, never stretched.
    const cs = getComputedStyle(els.get(name)!)
    const bw = parseFloat(cs.borderTopWidth) || 0
    const radius = cs.borderTopLeftRadius || '0px'
    const grows = b.w * b.h > a.w * a.h
    css.push(
      `::view-transition-group(${name}){box-sizing:border-box;border:${px(bw)} solid ${cs.borderTopColor};border-radius:${radius};background-color:${cs.backgroundColor};box-shadow:${cs.boxShadow}}`,
    )
    css.push(`::view-transition-image-pair(${name}){overflow:hidden;border-radius:calc(${radius} - ${px(bw)})}`)
    const place = `top:${px(-bw)};left:${px(-bw)};right:auto;bottom:auto`
    css.push(
      `::view-transition-old(${name}){${place};width:${px(a.w)};height:${px(a.h)};animation:${NAME_PREFIX}${grows ? 'fade-out-early' : 'fade-out-late'} ${ms} linear both}`,
    )
    css.push(
      `::view-transition-new(${name}){${place};width:${px(b.w)};height:${px(b.h)};animation:${NAME_PREFIX}${grows ? 'fade-in-late' : 'fade-in-end'} ${ms} linear both}`,
    )
  })
  return css.join('\n')
}

/**
 * Applies `update` (which must change the DOM synchronously, e.g. a
 * flushSync'd state change) with the cards animating from where they were
 * to where they land. Falls back to calling `update` at once when the
 * browser has no View Transitions, the user prefers reduced motion, or
 * anything about the transition fails.
 */
export function animateClipLayout(update: () => void, scope: ParentNode = document): void {
  const start = typeof document === 'undefined' ? null : startViewTransitionOf(document)
  if (!start || prefersReducedMotion()) {
    update()
    return
  }
  // One at a time: a second toggle while one runs ends the first and lands
  // at once, after the first's change, so the two apply in order.
  if (active) {
    const running = active
    running.skipTransition()
    void running.updateCallbackDone.catch(() => {}).finally(update)
    return
  }

  const cards = Array.from(scope.querySelectorAll<HTMLElement>('[data-clip-key]'))
  if (!cards.length) {
    update()
    return
  }
  // The cards on screen, with some room above and below for cards that
  // move into view. The rest move without animating: nobody sees them.
  const area = visibleArea(scrollParent(cards[0]))
  const height = area.bottom - area.top
  const bandTop = area.top - height
  const bandBottom = area.bottom + height * 1.5

  const root = document.documentElement
  const gen = ++generation
  clearNames()
  const els = new Map<string, HTMLElement>()
  const before = new Map<string, Box>()
  cards.forEach((el, i) => {
    const box = boxOf(el)
    if (box.y + box.h < bandTop || box.y > bandBottom) return
    const name = `${NAME_PREFIX}${i}`
    el.style.viewTransitionName = name
    els.set(name, el)
    before.set(name, box)
  })
  const rootName = root.style.viewTransitionName
  root.style.viewTransitionName = 'none'
  root.setAttribute(CLIP_VT_ATTR, '')

  const cleanup = () => {
    if (gen !== generation) return
    active = null
    clearNames()
    root.style.viewTransitionName = rootName
    root.removeAttribute(CLIP_VT_ATTR)
    document.getElementById(STYLE_ID)?.remove()
  }

  let transition: ViewTransitionLike
  try {
    transition = start(() => {
      update()
      const after = new Map<string, Box>()
      els.forEach((el, name) => {
        if (el.isConnected) after.set(name, boxOf(el))
      })
      const gap = parseFloat(getComputedStyle(cards[0].parentElement ?? cards[0]).rowGap) || 16
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = transitionCss(planClipMotion(before, after, gap), els, before, after, area)
      document.getElementById(STYLE_ID)?.remove()
      document.head.appendChild(style)
    })
  } catch {
    cleanup()
    update()
    return
  }
  active = transition
  void transition.ready.catch(() => {})
  void transition.updateCallbackDone.catch(() => {})
  void transition.finished.catch(() => {}).finally(cleanup)
}
