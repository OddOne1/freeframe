/**
 * The uploads panel's draggable edge: width follows the pointer, stays inside
 * its limits and the window, and is remembered for the next time it opens.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { useResizableWidth } from '../use-resizable-width'

function Panel() {
  const { width, handleProps } = useResizableWidth({
    storageKey: 'test.width',
    defaultWidth: 380,
    minWidth: 320,
    maxWidth: 960,
    reservedSpace: 100,
  })
  return (
    <div data-testid="panel" data-width={width}>
      <div data-testid="handle" {...handleProps} />
    </div>
  )
}

const width = () => Number(screen.getByTestId('panel').dataset.width)

beforeEach(() => {
  window.localStorage.clear()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
})

describe('useResizableWidth', () => {
  it('starts at the default width', () => {
    render(<Panel />)
    expect(width()).toBe(380)
  })

  it('follows a drag and remembers the result', () => {
    render(<Panel />)
    const handle = screen.getByTestId('handle')
    fireEvent.pointerDown(handle, { button: 0, clientX: 432, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 532, pointerId: 1 })
    expect(width()).toBe(480)
    fireEvent.pointerUp(handle, { clientX: 552, pointerId: 1 })
    expect(width()).toBe(500)
    expect(window.localStorage.getItem('test.width')).toBe('500')
  })

  it('never goes below the minimum or past the window', () => {
    render(<Panel />)
    const handle = screen.getByTestId('handle')
    fireEvent.pointerDown(handle, { button: 0, clientX: 400, pointerId: 1 })
    fireEvent.pointerUp(handle, { clientX: 0, pointerId: 1 })
    expect(width()).toBe(320)

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 })
    fireEvent.pointerDown(handle, { button: 0, clientX: 0, pointerId: 1 })
    fireEvent.pointerUp(handle, { clientX: 2000, pointerId: 1 })
    expect(width()).toBe(600)
  })

  it('opens at the stored width and re-clamps when the window shrinks', () => {
    window.localStorage.setItem('test.width', '900')
    render(<Panel />)
    expect(width()).toBe(900)
    act(() => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
      window.dispatchEvent(new Event('resize'))
    })
    expect(width()).toBe(700)
  })

  it('nudges with the arrow keys and resets on double-click', () => {
    render(<Panel />)
    const handle = screen.getByTestId('handle')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(width()).toBe(396)
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true })
    expect(width()).toBe(332)
    fireEvent.doubleClick(handle)
    expect(width()).toBe(380)
  })
})
