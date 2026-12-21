import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AlphaBackground } from '@/lib/alpha/background'

interface AlphaBackgroundState {
  /** What is painted behind transparent pixels. Shared by video and images. */
  background: AlphaBackground
  /** The colour used when `background` is 'custom'. */
  customColor: string
  setBackground: (background: AlphaBackground) => void
  setCustomColor: (color: string) => void
}

/**
 * Remembered per browser, not per asset: someone reviewing a batch of
 * transparent renders over a client's brand colour wants that colour on the
 * next file too, not a reset to the checkerboard every time.
 */
export const useAlphaBackgroundStore = create<AlphaBackgroundState>()(
  persist(
    (set) => ({
      background: 'checker',
      customColor: '#00b140',
      setBackground: (background) => set({ background }),
      setCustomColor: (customColor) => set({ customColor, background: 'custom' }),
    }),
    { name: 'ff-alpha-background' },
  ),
)
