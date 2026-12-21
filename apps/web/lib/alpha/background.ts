import type * as React from 'react'

/**
 * Backgrounds offered behind a transparent image or video.
 *
 * 'checker' is the convention every compositing app uses to say "this is
 * transparent"; the solid ones are for judging edges against the colour the
 * asset will actually sit on (black and white catch opposite fringe errors).
 */
export type AlphaBackground = 'checker' | 'black' | 'grey' | 'white' | 'custom'

export const ALPHA_BACKGROUNDS: ReadonlyArray<{ id: AlphaBackground; label: string }> = [
  { id: 'checker', label: 'Checkerboard' },
  { id: 'black', label: 'Black' },
  { id: 'grey', label: 'Grey' },
  { id: 'white', label: 'White' },
  { id: 'custom', label: 'Custom colour' },
]

const SOLID: Record<Exclude<AlphaBackground, 'checker' | 'custom'>, string> = {
  black: '#000000',
  grey: '#808080',
  white: '#ffffff',
}

/** Only #rgb / #rrggbb reaches a style attribute; anything else is ignored. */
export function isHexColor(value: string): boolean {
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)
}

/** CSS that paints `background` behind an element's transparent pixels. */
export function alphaBackgroundStyle(
  background: AlphaBackground,
  customColor: string,
): React.CSSProperties {
  if (background === 'checker') {
    return {
      backgroundColor: '#ffffff',
      backgroundImage:
        'conic-gradient(#cccccc 25%, #ffffff 0 50%, #cccccc 0 75%, #ffffff 0)',
      backgroundSize: '16px 16px',
    }
  }
  if (background === 'custom') {
    return { backgroundColor: isHexColor(customColor) ? customColor : '#000000' }
  }
  return { backgroundColor: SOLID[background] }
}
