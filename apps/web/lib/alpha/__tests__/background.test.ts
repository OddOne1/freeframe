import { describe, it, expect } from 'vitest'
import { alphaBackgroundStyle, isHexColor } from '../background'

describe('alphaBackgroundStyle', () => {
  it('draws a checkerboard by default', () => {
    const s = alphaBackgroundStyle('checker', '#123456')
    expect(String(s.backgroundImage)).toContain('conic-gradient')
    expect(s.backgroundSize).toBe('16px 16px')
  })

  it('uses solid colours for the presets', () => {
    expect(alphaBackgroundStyle('black', '').backgroundColor).toBe('#000000')
    expect(alphaBackgroundStyle('grey', '').backgroundColor).toBe('#808080')
    expect(alphaBackgroundStyle('white', '').backgroundColor).toBe('#ffffff')
  })

  it('uses the custom colour only when it is a plain hex value', () => {
    expect(alphaBackgroundStyle('custom', '#00b140').backgroundColor).toBe('#00b140')
    expect(alphaBackgroundStyle('custom', 'red; background:url(x)').backgroundColor).toBe('#000000')
  })
})

describe('isHexColor', () => {
  it.each([['#fff', true], ['#A1b2C3', true], ['fff', false], ['#ffff', false], ['url(x)', false]])(
    '%s → %s',
    (v, ok) => expect(isHexColor(v)).toBe(ok),
  )
})
