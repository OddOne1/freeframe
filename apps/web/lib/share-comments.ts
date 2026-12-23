import { readGuestIdentity } from '@/lib/guest-identity'
import { shareFetch } from '@/lib/share-fetch'
import type { Comment } from '@/types'

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'

/** The comments a share link shows for ONE version of an asset. Without a
 *  version id the server answers for the latest ready one. */
export async function fetchShareComments(
  token: string,
  assetId: string,
  versionId: string | null | undefined,
  shareSession?: string | null,
): Promise<Comment[]> {
  const params = new URLSearchParams({ asset_id: assetId })
  if (versionId) params.set('version_id', versionId)
  if (shareSession) params.set('share_session', shareSession)
  const res = await shareFetch(token, `${API_URL}/share/${token}/comments?${params}`)
  if (!res.ok) return []
  const json = await res.json()
  return Array.isArray(json) ? json : (json.comments ?? [])
}

/** Post a comment or reply through a share link, as the signed-in account if
 *  there is one and as the remembered guest otherwise. */
export async function postShareComment(
  token: string,
  assetId: string,
  payload: object,
  shareSession?: string | null,
): Promise<Comment> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  try {
    const t = localStorage.getItem('ff_access_token')
    if (t) headers['Authorization'] = `Bearer ${t}`
  } catch {}
  // §209 — the guest's name is remembered per share token.
  const guest = readGuestIdentity(token)
  const guestFields = guest ? { guest_name: guest.name, guest_email: guest.email } : {}
  const sp = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : ''
  const res = await fetch(`${API_URL}/share/${token}/comment?_=1${sp}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...payload, ...guestFields, asset_id: assetId }),
  })
  if (!res.ok) throw new Error('Failed to post comment')
  return res.json()
}
