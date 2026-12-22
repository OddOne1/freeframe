import { siteIconVersion } from '@/lib/site-icon'
import { apiInternalUrl, fetchSiteSettingsServer } from '@/lib/site-settings-server'

export const dynamic = 'force-dynamic'

/** The last custom favicon this server read, kept for when the API is away. */
let lastIcon: { version: string | null; body: ArrayBuffer } | null = null

function iconResponse(icon: { version: string | null; body: ArrayBuffer }, requested: string | null) {
  // Only a URL naming exactly this upload may be kept for long. Any other
  // one (/favicon.ico, an older ?v=) has to notice the next upload.
  const exact = icon.version !== null && icon.version === requested
  return new Response(icon.body, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': exact ? 'public, max-age=604800' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

/**
 * The tab icon: the custom favicon, or the bundled logo if none was uploaded.
 *
 * "None was uploaded" must be an answer from the API. When the API cannot be
 * reached this serves the last known icon, or an uncacheable 503 that leaves
 * the browser with the icon it already has. It never falls back to the
 * FreeFrame logo, which browsers would then store as this site's icon.
 */
export async function GET(request: Request) {
  const requested = new URL(request.url).searchParams.get('v')
  const settings = await fetchSiteSettingsServer({ fresh: true })

  if (settings && !settings.favicon_url) {
    lastIcon = null
    // Relative on purpose: behind a proxy, request.url has the container's host.
    return new Response(null, {
      status: 307,
      headers: { Location: '/logo-icon.png', 'Cache-Control': 'no-store' },
    })
  }

  if (settings?.favicon_url) {
    const version = siteIconVersion(settings.favicon_url)
    if (lastIcon && version !== null && lastIcon.version === version) {
      return iconResponse(lastIcon, requested)
    }
    try {
      const res = await fetch(apiInternalUrl() + settings.favicon_url, {
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      })
      if (res.ok) {
        lastIcon = { version, body: await res.arrayBuffer() }
        return iconResponse(lastIcon, requested)
      }
    } catch {
      // Storage or API unreachable: answered below.
    }
  }

  if (lastIcon) return iconResponse(lastIcon, requested)
  return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } })
}
