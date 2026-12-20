'use client'

import useSWR from 'swr'
import { api } from '@/lib/api'
import { resolveApiMediaUrl } from '@/lib/utils'
import type { ThemeColorTokens } from '@/lib/color-utils'
import type { RequireTwoFactorImpactResponse, SiteSettingsResponse } from '@/types'

/** Exported so the server-seeded SWR fallback keys on exactly this string
 *  (§178) — a mismatched literal there would silently seed nothing. */
export const SITE_SETTINGS_KEY = '/site-settings'

type LogoSide = 'dark' | 'light' | 'login'
type ColorTheme = 'light' | 'dark'

/**
 * Site-wide branding settings (org name + per-theme logo), shared across the
 * whole app via SWR's cache — every component calling this hook reads/writes
 * the same underlying data, so an update in the branding settings page shows
 * up in the sidebar (and anywhere else) without any extra plumbing.
 */
export function useSiteSettings() {
  const { data, isLoading, mutate } = useSWR<SiteSettingsResponse>(
    SITE_SETTINGS_KEY,
    (key: string) => api.get<SiteSettingsResponse>(key),
  )

  async function updateOrgName(orgName: string): Promise<void> {
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      org_name: orgName,
    })
    await mutate(updated, false)
  }

  // Uploaded straight through the API (see apps/api/routers/site_settings.py
  // ::upload_site_logo) rather than a presigned browser->S3 PUT -- AIStor is
  // only reachable over plain HTTP on the LAN, so a direct presigned URL
  // handed to this https:// page gets blocked as mixed content in browsers
  // without an override already set for this origin. One request now does
  // the upload and persists the *_s3_key server-side, instead of
  // upload-URL + PUT + PATCH.
  async function uploadLogo(side: LogoSide, file: File): Promise<void> {
    const formData = new FormData()
    formData.append('file', file)
    const updated = await api.upload<SiteSettingsResponse>(
            `/site-settings/logo-upload?side=${side}`,
      formData,
    )
    await mutate(updated, false)
  }

  async function uploadFavicon(file: File): Promise<void> {
    const formData = new FormData()
    formData.append('file', file)
    const updated = await api.upload<SiteSettingsResponse>('/site-settings/favicon-upload', formData)
    await mutate(updated, false)
  }

  /** Merges a partial set of base-token overrides into one theme's custom colors. */
  async function updateThemeColors(theme: ColorTheme, tokens: Partial<ThemeColorTokens>): Promise<void> {
    const current = data?.theme_colors ?? {}
    const updatedColors = {
      ...current,
      [theme]: { ...(current[theme] ?? {}), ...tokens },
    }
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      theme_colors: updatedColors,
    })
    await mutate(updated, false)
  }

  /** Clears one theme's custom colors (falls back to the original palette), or both if no theme is given. */
  async function resetThemeColors(theme?: ColorTheme): Promise<void> {
    let updatedColors: Record<string, unknown> | null
    if (!theme) {
      updatedColors = null
    } else {
      const current = { ...(data?.theme_colors ?? {}) }
      delete current[theme]
      updatedColors = Object.keys(current).length > 0 ? current : null
    }
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      theme_colors: updatedColors,
    })
    await mutate(updated, false)
  }

  /** The IANA zone the daily maintenance jobs read their wall clock from
   *  (§182). Celery itself stays on UTC; the jobs tick every 15 minutes and
   *  compare against this, so a change takes effect on the next tick with
   *  no restart. The server rejects an unknown zone with a 400. */
  async function updateTimezone(tz: string): Promise<void> {
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      timezone: tz,
    })
    await mutate(updated, false)
  }

  /** Whether every user on this instance must have 2FA (§191).
   *
   *  Superadmin-only in practice, like the storage cap below — PATCH
   *  /site-settings 403s for anyone else. Turning it ON does not lock
   *  anyone out: an unenrolled user's next login is routed into enrolment
   *  rather than refused. Turning it OFF does not un-enrol anyone who
   *  opted in themselves, which is why the login screen still has to
   *  handle a 2FA challenge with this set to false. */
  async function updateRequireTwoFactor(enabled: boolean): Promise<number | null> {
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      require_2fa: enabled,
    })
    await mutate(updated, false)
    // §207 — the authoritative number, straight from the row count of the
    // UPDATE that did the bumping. Returned rather than swallowed so the
    // caller can report what actually happened instead of repeating the
    // preview figure it showed beforehand, which may have been read a
    // moment before somebody enrolled.
    return updated.two_factor_signed_out_count ?? null
  }

  /** §207 — how many people turning the requirement on would sign out,
   *  without turning it on. For the confirmation dialog, which has to show a
   *  number before the admin decides.
   *
   *  Not cached through SWR on purpose: it is read at the moment the admin
   *  reaches for the switch, and a stale answer is worse than a fresh
   *  request. The server computes it from the same predicate the write uses,
   *  so the two agree about who is in scope. */
  async function previewRequireTwoFactorImpact(): Promise<number> {
    const res = await api.get<RequireTwoFactorImpactResponse>(
      '/site-settings/require-2fa-impact',
    )
    return res.affected_users
  }

  /** Platform-wide total storage cap (superadmin-only in practice --
   * PATCH /site-settings 403s for anyone else). null clears it (no cap). */
  async function updateTotalStorageLimit(bytes: number | null): Promise<void> {
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      total_storage_limit_bytes: bytes,
    })
    await mutate(updated, false)
  }

  /**
   * Back to the default workspace name and palette.
   *
   * §178 — the four `*_s3_key` nulls this used to send are gone. A brand
   * image, once set, is never cleared: the backend ignores a null for those
   * columns (see BRAND_IMAGE_FIELDS in routers/site_settings.py), so sending
   * them would have been a request that quietly did nothing. Not sending
   * them is what makes this function's name honest about its own scope.
   * `removeLogo`/`removeFavicon` are gone from this hook for the same
   * reason — a clear-to-empty that cannot happen should not be callable.
   */
  async function resetAll(): Promise<void> {
    const updated = await api.patch<SiteSettingsResponse>(SITE_SETTINGS_KEY, {
      org_name: 'FreeFrame',
      theme_colors: null,
    })
    await mutate(updated, false)
  }

  return {
    isLoading,
    orgName: data?.org_name ?? 'FreeFrame',
    // Backend hands back relative /stream/... proxy paths (see
    // apps/api/routers/site_settings.py::_to_response) — same as thumbnail_url
    // elsewhere in this app, they need the API origin prefixed before use in
    // an <img src>, otherwise the browser resolves them against the Next.js
    // frontend origin instead of the FastAPI backend and 404s.
    logoDarkUrl: resolveApiMediaUrl(data?.logo_dark_url ?? null),
    logoLightUrl: resolveApiMediaUrl(data?.logo_light_url ?? null),
    logoLoginUrl: resolveApiMediaUrl(data?.logo_login_url ?? null),
    faviconUrl: resolveApiMediaUrl(data?.favicon_url ?? null),
    themeColors: data?.theme_colors ?? null,
    totalStorageLimitBytes: data?.total_storage_limit_bytes ?? null,
    timezone: data?.timezone ?? 'UTC',
    // Defaults to false for the same reason the backend's column does: an
    // instance that has not answered this question does not require 2FA.
    // The login screen reads this to decide which sign-in method to offer,
    // so it is seeded server-side (see app/(auth)/layout.tsx) rather than
    // left to arrive after the first paint.
    requireTwoFactor: data?.require_2fa ?? false,
    // False on a satellite server (backs up to its primary, never shares).
    // The API refuses new share links there anyway; this only hides the UI.
    sharingEnabled: data?.sharing_enabled ?? true,
    // Null for non-superadmins/anonymous callers -- see SiteSettingsResponse.
    totalStorageUsedBytes: data?.total_storage_used_bytes ?? null,
    updateOrgName,
    uploadLogo,
    uploadFavicon,
    updateThemeColors,
    resetThemeColors,
    updateTotalStorageLimit,
    updateTimezone,
    updateRequireTwoFactor,
    previewRequireTwoFactorImpact,
    resetAll,
  }
}
