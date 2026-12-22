'use client'

import { useEffect } from 'react'
import { useSiteSettings } from '@/hooks/use-site-settings'
import { siteIconHref } from '@/lib/site-icon'

// Marker attribute so this component can find and remove *only* the extra
// link element it created itself -- never the one Next's App Router
// head-metadata system rendered from generateMetadata's icons field in
// app/layout.tsx. That SSR'd link is part of React's own fiber tree and
// tracked across client-side navigations; removing it out from under React
// crashes the app on the next route change with "TypeError: null is not an
// object (evaluating '(n=n.stateNode).parentNode.removeChild')" -- a full
// page reload always looked fine (fresh fiber tree), which made this easy
// to miss in testing. A previous version of this component did exactly
// that and had to be fixed.
const REFRESH_MARKER = 'data-ff-favicon-refresh'

/**
 * Keeps an open tab's icon in sync when a superadmin uploads a new favicon.
 * generateMetadata in app/layout.tsx already links the right icon for the
 * first load; both use siteIconHref, so the URL here changes only when the
 * upload does, not every time the settings are fetched again.
 *
 * Two things happen when the icon changes:
 * 1. The React/SSR-owned <link rel="icon"> has its href mutated in place
 *    (safe -- never removed, so React's own reconciliation is untouched).
 * 2. A second, separately marked <link rel="icon"> -- created and owned
 *    entirely by this component -- is removed and re-inserted fresh. Since
 *    React never rendered this element, doing this is always safe, and
 *    Safari treats a brand-new DOM insertion as a genuinely new resource,
 *    which works around Safari's known failure to repaint the tab icon on
 *    an in-place href mutation alone. It's appended after the primary
 *    link so it takes priority in the browsers that respect DOM order for
 *    same-priority icon links.
 */
export function FaviconInitializer() {
  const { faviconUrl } = useSiteSettings()

  const href = faviconUrl ? siteIconHref(faviconUrl) : null

  useEffect(() => {
    if (!href) return

    // 1. Mutate the SSR-owned link in place -- React keeps ownership.
    const primary = document.querySelector<HTMLLinkElement>("link[rel~='icon']:not([" + REFRESH_MARKER + "])")
    if (primary && primary.getAttribute('href') !== href) {
      primary.setAttribute('href', href)
    }

    // 2. Remove and recreate only our own marked link -- React never
    //    tracks this element, so this is safe on every navigation.
    document.querySelectorAll<HTMLLinkElement>('link[' + REFRESH_MARKER + ']').forEach((el) => el.remove())
    const refreshLink = document.createElement('link')
    refreshLink.rel = 'icon'
    refreshLink.href = href
    refreshLink.setAttribute(REFRESH_MARKER, '')
    document.head.appendChild(refreshLink)
  }, [href])

  return null
}
