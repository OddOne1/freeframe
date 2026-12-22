// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { siteIconHref } from '@/lib/site-icon'

const signed = (id: string, token: string) => `/stream/hls/favicon-${id}.png?token=${token}`

describe('siteIconHref', () => {
  it('stays the same when only the signed token changes', () => {
    expect(siteIconHref(signed('a-1', 'x'))).toBe('/site-icon.png?v=a-1')
    expect(siteIconHref(signed('a-1', 'y'))).toBe(siteIconHref(signed('a-1', 'x')))
  })

  it('never names the bundled logo when the settings are unknown', () => {
    expect(siteIconHref(undefined)).toBe('/site-icon.png')
    expect(siteIconHref(null)).toBe('/site-icon.png')
  })
})

describe('GET /site-icon.png', () => {
  let GET: (request: Request) => Promise<Response>
  let faviconUrl: string | null
  let apiUp: boolean
  let storageUp: boolean

  beforeEach(async () => {
    faviconUrl = signed('one', 't')
    apiUp = true
    storageUp = true
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!apiUp) throw new Error('connection refused')
      if (url.endsWith('/site-settings')) return Response.json({ favicon_url: faviconUrl })
      return storageUp
        ? new Response(url.match(/favicon-(\w+)/)![1])
        : new Response(null, { status: 404 })
    }))
    vi.resetModules()
    GET = (await import('@/app/site-icon.png/route')).GET
  })

  const get = (query = '') => GET(new Request('http://web:3000/site-icon.png' + query))

  it('serves the custom favicon, kept long only under its own version', async () => {
    const exact = await get('?v=one')
    expect(await exact.text()).toBe('one')
    expect(exact.headers.get('cache-control')).toContain('max-age=604800')
    expect((await get()).headers.get('cache-control')).toContain('max-age=300')
    expect((await get('?v=older')).headers.get('cache-control')).toContain('max-age=300')
  })

  it('serves a new upload at once', async () => {
    await get()
    faviconUrl = signed('two', 't')
    expect(await (await get('?v=two')).text()).toBe('two')
  })

  it('uses the bundled logo only when the API says none was uploaded', async () => {
    faviconUrl = null
    const res = await get()
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('/logo-icon.png')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('keeps the last known icon while the API is away', async () => {
    await get()
    apiUp = false
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('one')
  })

  it.each([
    ['API', () => { apiUp = false }],
    ['storage', () => { storageUp = false }],
  ])('answers an uncacheable 503, not the logo, with no icon known and the %s away', async (_, fail) => {
    fail()
    const res = await get()
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})
