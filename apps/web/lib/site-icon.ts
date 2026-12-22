/**
 * The one URL the browser is ever given for the tab icon.
 *
 * `/site-icon.png` (app/site-icon.png/route.ts) answers with the custom
 * favicon when there is one. The page never has to know: it used to link the
 * signed `/stream/...` URL directly, or the bundled FreeFrame logo when the
 * settings could not be read, and prerendered pages then kept whichever of
 * the two they were built with.
 */
export const SITE_ICON_PATH = '/site-icon.png'

/** Identifies one uploaded favicon: the id in its file name. The signed
 *  token in the same URL changes on every response, so it cannot be used. */
export function siteIconVersion(faviconUrl: string | null | undefined): string | null {
  return faviconUrl?.match(/\/favicon-([\w-]+)\.png(?:\?|$)/)?.[1] ?? null
}

/** `?v=` changes only when a new favicon is uploaded, so browsers (Safari
 *  above all, which keeps icons per URL) fetch it once and then keep it. */
export function siteIconHref(faviconUrl: string | null | undefined): string {
  const version = siteIconVersion(faviconUrl)
  return version ? `${SITE_ICON_PATH}?v=${version}` : SITE_ICON_PATH
}
