/**
 * The clip library's API (docs/clip-library.md), for the team and for a
 * client holding a link.
 *
 * The two never mix: `libraryApi` uses the signed-in account, `clientApi`
 * uses only the link's own session and never sends or refreshes a login, so
 * a link looks the same to somebody who happens to be signed in.
 */
import { api, ApiError } from '@/lib/api'
import { friendlyHttpError, NETWORK_UNREACHABLE } from '@/lib/http-errors'

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'

export type ListKind = 'person' | 'event' | 'topic' | 'collection'
export type LibrarySort = 'relevance' | 'newest' | 'title' | 'shortest' | 'longest'
export type CutAspect = 'original' | '9:16' | '16:9'

export interface ListRef {
  id: string
  name: string
  kind: ListKind
}

export interface LibraryList extends ListRef {
  clip_count: number
  /** A working client link shows this list. */
  shared: boolean
  can_manage: boolean
}

/** What a client and the team both get of a saved clip. */
export interface BaseClip {
  id: string
  title: string
  speaker: string | null
  topics: string[]
  transcript: string
  /** The whole saved file; in/out are the team's cut inside it. */
  length_ms: number
  in_ms: number
  out_ms: number
  lists: ListRef[]
  /** null when nothing was searched for. */
  match: 'exact' | 'close' | null
  stream_url: string | null
  thumbnail_url: string | null
  /** Average stars, null while nobody voted. */
  rating: number | null
  votes: number
  my_stars: number | null
}

export interface Rating {
  rating: number | null
  votes: number
  my_stars: number | null
}

export interface TeamClip extends BaseClip {
  project_id: string
  project_name: string
  source_name: string
  source_available: boolean
  status: 'rendering' | 'ready' | 'failed'
  error: string | null
  can_edit: boolean
  created_at: string
}

export interface Facets {
  speakers: { name: string; count: number }[]
  topics: { name: string; count: number }[]
  lists: (ListRef & { count: number })[]
}

export interface ClipPage<C extends BaseClip> {
  total: number
  page: number
  page_size: number
  items: C[]
  facets: Facets
}

export interface ClipQuery {
  q?: string
  list_id?: string | null
  speaker?: string | null
  topic?: string | null
  sort?: LibrarySort
  page?: number
}

export interface Cut {
  id: string | null
  status: 'queued' | 'running' | 'done' | 'failed'
  progress: number
  download_url: string | null
  error: string | null
}

export interface CutRequest {
  start_ms: number
  end_ms: number
  aspect: CutAspect
}

export interface LibraryLink {
  id: string
  token: string
  name: string
  is_enabled: boolean
  expires_at: string | null
  allow_download: boolean
  allow_trim: boolean
  lists: ListRef[]
  clip_count: number
  created_at: string
  last_opened_at: string | null
}

export interface LinkActivity {
  action: 'opened' | 'downloaded'
  clip_title: string | null
  detail: CutRequest | null
  created_at: string
}

export interface ClientInfo {
  name: string
  allow_download: boolean
  allow_trim: boolean
}

export function clipQuery(p: ClipQuery): string {
  const qs = new URLSearchParams()
  if (p.q?.trim()) qs.set('q', p.q.trim())
  if (p.list_id) qs.set('list_id', p.list_id)
  if (p.speaker) qs.set('speaker', p.speaker)
  if (p.topic) qs.set('topic', p.topic)
  if (p.sort && p.sort !== 'relevance') qs.set('sort', p.sort)
  if (p.page && p.page > 1) qs.set('page', String(p.page))
  const s = qs.toString()
  return s ? `?${s}` : ''
}

// ─── The team ────────────────────────────────────────────────────────────────

/** Every project has a library of its own; these also key the SWR cache. */
export const listsKey = (projectId: string) => `/library/lists?project_id=${projectId}`
export const linksKey = (projectId: string) => `/library/links?project_id=${projectId}`

export const libraryApi = {
  clips: (projectId: string, p: ClipQuery) => {
    const qs = clipQuery(p)
    return api.get<ClipPage<TeamClip>>(`/library/clips?project_id=${projectId}${qs && `&${qs.slice(1)}`}`)
  },
  lists: (projectId: string) => api.get<LibraryList[]>(listsKey(projectId)),
  createList: (projectId: string, name: string, kind: ListKind) =>
    api.post<LibraryList>('/library/lists', { project_id: projectId, name, kind }),
  patchList: (id: string, body: { name?: string; kind?: ListKind }) =>
    api.patch<LibraryList>(`/library/lists/${id}`, body),
  deleteList: (id: string) => api.delete<void>(`/library/lists/${id}`),
  save: (body: {
    source_id: string
    start_ms: number
    end_ms: number
    title?: string
    list_ids: string[]
    extra_ms: number
  }) => api.post<TeamClip>('/library/clips', body),
  patchClip: (
    id: string,
    body: Partial<{ title: string; topics: string[]; in_ms: number; out_ms: number; list_ids: string[] }>,
  ) => api.patch<TeamClip>(`/library/clips/${id}`, body),
  rate: (id: string, stars: number) => api.put<Rating>(`/library/clips/${id}/rating`, { stars }),
  retryClip: (id: string) => api.post<TeamClip>(`/library/clips/${id}/retry`),
  deleteClip: (id: string) => api.delete<void>(`/library/clips/${id}`),
  cut: (id: string, body: CutRequest) => api.post<Cut>(`/library/clips/${id}/downloads`, body),
  getCut: (id: string) => api.get<Cut>(`/library/downloads/${id}`),
  links: (projectId: string) => api.get<LibraryLink[]>(linksKey(projectId)),
  createLink: (body: {
    project_id: string
    name: string
    password: string
    list_ids: string[]
    expires_at: string | null
    allow_download: boolean
    allow_trim: boolean
  }) => api.post<LibraryLink>('/library/links', body),
  patchLink: (
    id: string,
    body: Partial<{
      name: string
      password: string
      list_ids: string[]
      expires_at: string | null
      is_enabled: boolean
      allow_download: boolean
      allow_trim: boolean
    }>,
  ) => api.patch<LibraryLink>(`/library/links/${id}`, body),
  deleteLink: (id: string) => api.delete<void>(`/library/links/${id}`),
  activity: (id: string) => api.get<LinkActivity[]>(`/library/links/${id}/activity`),
}

/** The address a client opens. */
export const linkUrl = (token: string) => `${window.location.origin}/clips/${token}`

// Easy to read out on the phone: no 0/O, 1/l/I.
const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

/** Three groups of four, about 59 bits. */
export function suggestPassword(): string {
  const out: string[] = []
  while (out.length < 12) {
    for (const n of Array.from(crypto.getRandomValues(new Uint8Array(24)))) {
      // Rejecting the tail keeps every character equally likely.
      if (n < 256 - (256 % PASSWORD_ALPHABET.length) && out.length < 12) {
        out.push(PASSWORD_ALPHABET[n % PASSWORD_ALPHABET.length])
      }
    }
  }
  return [0, 4, 8].map((i) => out.slice(i, i + 4).join('')).join('-')
}

// ─── A client with a link ────────────────────────────────────────────────────

async function clientRequest<T>(
  token: string,
  path: string,
  session: string | null,
  body?: unknown,
  voter?: string,
): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${API_URL}/library/shared/${encodeURIComponent(token)}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(session ? { 'X-Library-Session': session } : {}),
        ...(voter ? { 'X-Library-Voter': encodeURIComponent(voter) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, NETWORK_UNREACHABLE, 'network_error')
  }
  if (!res.ok) {
    const detail = await res.json().then((b) => b?.detail, () => null)
    throw new ApiError(res.status, typeof detail === 'string' ? detail : friendlyHttpError(res.status))
  }
  return (await res.json()) as T
}

export const clientApi = {
  check: (token: string) => clientRequest<{ requires_password: true }>(token, '', null),
  unlock: (token: string, password: string) =>
    clientRequest<{ session: string }>(token, '/unlock', null, { password }),
  info: (token: string, session: string) => clientRequest<ClientInfo>(token, '/info', session),
  clips: (token: string, session: string, p: ClipQuery, voter?: string) =>
    clientRequest<ClipPage<BaseClip>>(token, `/clips${clipQuery(p)}`, session, undefined, voter),
  rate: (token: string, session: string, id: string, name: string, stars: number) =>
    clientRequest<Rating>(token, `/clips/${id}/rating`, session, { name, stars }),
  cut: (token: string, session: string, id: string, body: CutRequest) =>
    clientRequest<Cut>(token, `/clips/${id}/downloads`, session, body),
  getCut: (token: string, session: string, id: string) =>
    clientRequest<Cut>(token, `/downloads/${id}`, session),
}
