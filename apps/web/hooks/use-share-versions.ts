'use client'

import * as React from 'react'
import { shareFetch } from '@/lib/share-fetch'
import type { AssetVersion } from '@/types'

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'

/** What a share call needs to identify itself. */
export interface ShareAccess {
  token: string
  shareSession?: string | null
}

interface ShareVersionRow {
  id: string
  version_number: number
  created_at: string
  fps: number | null
  duration_seconds: number | null
}

/**
 * The versions a share viewer may switch between, newest first. Empty when the
 * link has versions turned off or the asset has only one — the server decides.
 */
export async function fetchShareVersions(
  token: string,
  assetId: string,
  shareSession?: string | null,
): Promise<AssetVersion[]> {
  const sp = shareSession ? `?share_session=${encodeURIComponent(shareSession)}` : ''
  try {
    const res = await shareFetch(token, `${API_URL}/share/${token}/versions/${assetId}${sp}`)
    if (!res.ok) return []
    const rows: unknown = await res.json()
    if (!Array.isArray(rows)) return []
    return (rows as ShareVersionRow[]).map((r) => ({
      id: r.id,
      asset_id: assetId,
      version_number: r.version_number,
      processing_status: 'ready',
      created_by: '',
      created_at: r.created_at,
      deleted_at: null,
      files: [{ fps: r.fps, duration_seconds: r.duration_seconds }],
    })) as unknown as AssetVersion[]
  } catch {
    return []
  }
}

export function useShareVersions(token: string, assetId: string, shareSession?: string | null) {
  const [state, setState] = React.useState<{ assetId: string; versions: AssetVersion[] }>({
    assetId,
    versions: [],
  })
  React.useEffect(() => {
    let live = true
    fetchShareVersions(token, assetId, shareSession).then((versions) => {
      if (live) setState({ assetId, versions })
    })
    return () => {
      live = false
    }
  }, [token, assetId, shareSession])
  return state.assetId === assetId ? state.versions : []
}

/**
 * The stream of one specific version. URLs are RAW, as the API sent them: the
 * consumer resolves them (see lib/utils.ts). `versionId` null = fetch nothing.
 */
export function useShareStream(
  token: string,
  assetId: string,
  versionId: string | null,
  shareSession?: string | null,
) {
  const [state, setState] = React.useState<{
    versionId: string | null
    url: string | null
    alphaUrl: string | null
    thumbnailUrl: string | null
    failed: boolean
  }>({ versionId: null, url: null, alphaUrl: null, thumbnailUrl: null, failed: false })

  React.useEffect(() => {
    if (!versionId) return
    let live = true
    const sp = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : ''
    shareFetch(token, `${API_URL}/share/${token}/stream/${assetId}?version_id=${versionId}${sp}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('stream'))))
      .then((data) => {
        if (!live) return
        setState({
          versionId,
          url: data.url,
          alphaUrl: data.alpha_url ?? null,
          thumbnailUrl: data.thumbnail_url ?? null,
          failed: false,
        })
      })
      .catch(() => {
        if (live) setState({ versionId, url: null, alphaUrl: null, thumbnailUrl: null, failed: true })
      })
    return () => {
      live = false
    }
  }, [token, assetId, versionId, shareSession])

  // Never hand out the previous version's URL while the next one is loading.
  return state.versionId === versionId && versionId
    ? state
    : { versionId, url: null, alphaUrl: null, thumbnailUrl: null, failed: false }
}
