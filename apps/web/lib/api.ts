import { getAccessToken, refreshAccessToken } from './auth'
import { friendlyHttpError, NETWORK_UNREACHABLE } from './http-errors'

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'

export class ApiError extends Error {
  status: number
  detail: string
  /**
   * A machine-readable code, when the server sent one (§213).
   *
   * FastAPI's `detail` is usually prose. Some endpoints now return
   * `{"code": "...", "message": "..."}` because the CLIENT has to branch:
   * `no_such_upload` from `GET /upload/parts` means "start a fresh
   * upload", which is a different action from "show the user an error".
   * Matching on the message text is how that breaks the first time
   * someone improves the wording.
   */
  code?: string

  constructor(status: number, detail: string, code?: string) {
    super(detail)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
    this.code = code
  }
}

interface RequestOptions {
  headers?: Record<string, string>
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
  const buildHeaders = (token: string | null): Record<string, string> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...options?.headers,
    }
    if (token) {
      headers['Authorization'] = `Bearer ${token}`
    }
    return headers
  }

  const execute = async (token: string | null): Promise<Response> => {
    try {
      return await fetch(`${API_URL}${path}`, {
        method,
        cache: 'no-store',
        headers: buildHeaders(token),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch {
      // Offline, DNS, CORS on a proxy error page: the browser says only
      // "Failed to fetch". Status 0 means "never got an answer".
      throw new ApiError(0, NETWORK_UNREACHABLE, 'network_error')
    }
  }

  let token = getAccessToken()
  let response = await execute(token)

  // On 401, attempt a token refresh and retry once
  if (response.status === 401) {
    const newToken = await refreshAccessToken()
    if (newToken) {
      response = await execute(newToken)
    }
  }

  if (!response.ok) {
    // Replaced below when the body is FreeFrame JSON; a proxy or
    // Cloudflare page keeps this sentence.
    let detail = friendlyHttpError(response.status)
    let code: string | undefined
    try {
      const errorBody = await response.json()
      if (errorBody?.detail) {
        if (typeof errorBody.detail === 'string') {
          detail = errorBody.detail
        } else if (Array.isArray(errorBody.detail)) {
          // FastAPI validation errors: [{loc: [...], msg: "...", type: "..."}]
          detail = errorBody.detail
            .map((e: { msg?: string; loc?: string[] }) => e.msg || 'Validation error')
            .join('; ')
        } else {
          // §213 — a structured detail. Its `message` is what a person
          // reads; its `code` is what the caller branches on.
          const d = errorBody.detail as { code?: unknown; message?: unknown }
          if (typeof d.code === 'string') code = d.code
          detail = typeof d.message === 'string' ? d.message : JSON.stringify(errorBody.detail)
        }
      }
    } catch {
      // not JSON: keep the plain-language fallback
    }
    throw new ApiError(response.status, detail, code)
  }

  // Handle empty responses (e.g. 204 No Content, or empty body)
  if (response.status === 204 || response.headers.get('content-length') === '0') {
    return undefined as unknown as T
  }

  const contentType = response.headers.get('content-type')
  if (!contentType || !contentType.includes('application/json')) {
    return undefined as unknown as T
  }

  const text = await response.text()
  if (!text) {
    return undefined as unknown as T
  }

  return JSON.parse(text) as T
}

async function uploadRequest<T>(path: string, formData: FormData): Promise<T> {
  const buildHeaders = (token: string | null): Record<string, string> => {
    const headers: Record<string, string> = {}
    if (token) headers['Authorization'] = `Bearer ${token}`
    return headers
  }

  const execute = async (token: string | null): Promise<Response> => {
    try {
      return await fetch(`${API_URL}${path}`, {
        method: 'POST',
        headers: buildHeaders(token),
        body: formData,
      })
    } catch {
      throw new ApiError(0, NETWORK_UNREACHABLE, 'network_error')
    }
  }

  let token = getAccessToken()
  let response = await execute(token)

  if (response.status === 401) {
    const newToken = await refreshAccessToken()
    if (newToken) response = await execute(newToken)
  }

  if (!response.ok) {
    let detail = friendlyHttpError(response.status)
    try {
      const errorBody = await response.json()
      if (errorBody?.detail) detail = typeof errorBody.detail === 'string' ? errorBody.detail : JSON.stringify(errorBody.detail)
    } catch {}
    throw new ApiError(response.status, detail)
  }

  if (response.status === 204) return undefined as unknown as T
  const text = await response.text()
  return text ? (JSON.parse(text) as T) : (undefined as unknown as T)
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) =>
    request<T>('GET', path, undefined, options),

  post: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>('POST', path, body, options),

  patch: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>('PATCH', path, body, options),

  put: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>('PUT', path, body, options),

  delete: <T>(path: string, options?: RequestOptions) =>
    request<T>('DELETE', path, undefined, options),

  upload: <T>(path: string, formData: FormData) =>
    uploadRequest<T>(path, formData),
}

export type { ApiError as ApiErrorType }
