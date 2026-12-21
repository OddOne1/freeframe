/**
 * A video with an alpha channel plays its transparency rendition (colour
 * over matte) through the WebGL canvas, with a background switcher in the
 * transport bar. Everything else plays exactly as before.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.stubEnv('NEXT_PUBLIC_API_URL', '/api')
// VideoFrameConstraint measures the frame box; jsdom has no ResizeObserver.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })

const seenUrls: (string | null)[] = []
const canvasProps: Record<string, unknown>[] = []
let webgl2 = true

vi.mock('@/hooks/use-video-player', () => ({
  useVideoPlayer: (url: string | null) => {
    seenUrls.push(url)
    return {
      videoRef: { current: null },
      hlsRef: { current: null },
      isPlaying: false, currentTime: 0, duration: 0, buffered: 0,
      volume: 1, isMuted: false, playbackRate: 1,
      qualityLevels: [], currentQuality: -1,
      isLoading: false, isFullscreen: false, fullscreenMode: 'element', error: null,
      play: vi.fn(), pause: vi.fn(), togglePlay: vi.fn(), seek: vi.fn(),
      setPlaybackRate: vi.fn(), setQuality: vi.fn(), setVolume: vi.fn(),
      toggleMute: vi.fn(), toggleFullscreen: vi.fn(), stepFrame: vi.fn(),
    }
  },
}))

vi.mock('@/lib/lut/webgl-lut', () => ({ isWebGL2Available: () => webgl2 }))

vi.mock('@/stores/review-store', () => ({
  useReviewStore: () => ({
    playheadTime: 0, setPlayheadTime: vi.fn(), timeFormat: 'timecode',
    setTimeFormat: vi.fn(), isDrawingMode: false, setDrawingMode: vi.fn(),
    currentVersion: null, focusedCommentId: null, setFocusedCommentId: vi.fn(),
  }),
}))

vi.mock('../review-provider', () => ({
  useReview: () => ({
    asset: null, versions: [], comments: [], isLoading: false,
    registerPauseHandler: vi.fn(),
  }),
}))

vi.mock('../progress-bar', () => ({ ProgressBar: () => null }))
vi.mock('../lut-canvas', () => ({
  LutCanvas: (p: Record<string, unknown>) => {
    canvasProps.push(p)
    return null
  },
}))
vi.mock('@/lib/api', () => ({ api: { get: vi.fn(() => new Promise(() => {})) } }))

import { VideoPlayer } from '../video-player'
import { useAlphaBackgroundStore } from '@/stores/alpha-background-store'

const MAIN = '/stream/hls/master.m3u8?token=t'
const ALPHA = '/stream/hls/alpha/master.m3u8?token=t'

beforeEach(() => {
  seenUrls.length = 0
  canvasProps.length = 0
  webgl2 = true
  useAlphaBackgroundStore.setState({ background: 'checker', customColor: '#00b140' })
})

describe('a video with a transparency rendition', () => {
  it('plays the matte ladder, never the flat one first', async () => {
    render(<VideoPlayer assetId="a1" initialStreamUrl={MAIN} initialAlphaStreamUrl={ALPHA} />)
    await waitFor(() => expect(seenUrls).toContain('/api' + ALPHA))
    expect(seenUrls).not.toContain('/api' + MAIN)
  })

  it('shows the background switcher, and it changes the backdrop', async () => {
    render(<VideoPlayer assetId="a1" initialStreamUrl={MAIN} initialAlphaStreamUrl={ALPHA} />)
    fireEvent.click(await screen.findByTestId('alpha-background-button'))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /white/i }))
    expect(useAlphaBackgroundStore.getState().background).toBe('white')
    expect(screen.queryByTestId('alpha-background-menu')).toBeNull()
  })

  it('falls back to the normal ladder without WebGL2', async () => {
    webgl2 = false
    render(<VideoPlayer assetId="a1" initialStreamUrl={MAIN} initialAlphaStreamUrl={ALPHA} />)
    await waitFor(() => expect(seenUrls).toContain('/api' + MAIN))
    expect(seenUrls).not.toContain('/api' + ALPHA)
    expect(screen.queryByTestId('alpha-background-button')).toBeNull()
  })
})

describe('a video without one', () => {
  it('plays as before, with no switcher', async () => {
    render(<VideoPlayer assetId="a1" initialStreamUrl={MAIN} />)
    await waitFor(() => expect(seenUrls).toContain('/api' + MAIN))
    expect(screen.queryByTestId('alpha-background-button')).toBeNull()
    expect(screen.queryByTestId('alpha-backdrop')).toBeNull()
  })
})
