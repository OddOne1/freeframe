'use client'

import * as React from 'react'

interface Options {
  /** localStorage key the chosen width is kept under. */
  storageKey: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  /**
   * Space on screen the panel may never take, e.g. the sidebar rail to its
   * left plus a strip on the right so the backdrop stays clickable.
   */
  reservedSpace?: number
}

function clamp(width: number, min: number, max: number, reserved: number): number {
  const viewportMax = typeof window === 'undefined' ? max : window.innerWidth - reserved
  // A narrow window wins over minWidth: the panel must never be wider than
  // the screen it is on.
  const upper = Math.max(Math.min(max, viewportMax), Math.min(min, viewportMax))
  return Math.round(Math.min(Math.max(width, min), upper))
}

/**
 * A panel width the user sets by dragging its right edge.
 *
 * The width is kept in localStorage so the panel opens at the size it was
 * left at, and is re-clamped whenever the window is resized so a width
 * chosen on a large monitor never pushes the panel off a smaller one.
 * Arrow keys on the handle nudge the width for keyboard users.
 */
export function useResizableWidth({
  storageKey,
  defaultWidth,
  minWidth,
  maxWidth,
  reservedSpace = 0,
}: Options) {
  const [width, setWidthState] = React.useState(defaultWidth)
  const [dragging, setDragging] = React.useState(false)

  const setWidth = React.useCallback(
    (next: number, persist = true) => {
      const clamped = clamp(next, minWidth, maxWidth, reservedSpace)
      setWidthState(clamped)
      if (persist) {
        try {
          window.localStorage.setItem(storageKey, String(clamped))
        } catch {
          // Private mode or storage full: the width just won't be remembered.
        }
      }
    },
    [storageKey, minWidth, maxWidth, reservedSpace],
  )

  // Read the stored width after mount, so server and first client render
  // agree, then keep it inside the window as the window changes.
  React.useEffect(() => {
    let stored = defaultWidth
    try {
      const raw = window.localStorage.getItem(storageKey)
      const parsed = raw == null ? NaN : Number(raw)
      if (Number.isFinite(parsed)) stored = parsed
    } catch {
      // ignore
    }
    setWidthState(clamp(stored, minWidth, maxWidth, reservedSpace))

    const onResize = () => setWidthState((w) => clamp(w, minWidth, maxWidth, reservedSpace))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [storageKey, defaultWidth, minWidth, maxWidth, reservedSpace])

  const onPointerDown = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      const startX = e.clientX
      const startWidth = width
      const target = e.currentTarget
      target.setPointerCapture?.(e.pointerId)
      setDragging(true)

      const onMove = (ev: PointerEvent) => setWidth(startWidth + (ev.clientX - startX), false)
      const onUp = (ev: PointerEvent) => {
        setWidth(startWidth + (ev.clientX - startX), true)
        setDragging(false)
        target.removeEventListener('pointermove', onMove)
        target.removeEventListener('pointerup', onUp)
        target.removeEventListener('pointercancel', onUp)
      }
      target.addEventListener('pointermove', onMove)
      target.addEventListener('pointerup', onUp)
      target.addEventListener('pointercancel', onUp)
    },
    [width, setWidth],
  )

  const onKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      const step = e.shiftKey ? 64 : 16
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setWidth(width - step)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        setWidth(width + step)
      }
    },
    [width, setWidth],
  )

  const reset = React.useCallback(() => setWidth(defaultWidth), [setWidth, defaultWidth])

  return {
    width,
    dragging,
    handleProps: {
      onPointerDown,
      onKeyDown,
      onDoubleClick: reset,
      role: 'separator' as const,
      'aria-orientation': 'vertical' as const,
      'aria-valuenow': width,
      'aria-valuemin': minWidth,
      'aria-valuemax': maxWidth,
      tabIndex: 0,
    },
  }
}
