/**
 * Multi-file uploads in the browser: files wait their turn.
 *
 * Every picked file used to start at once, each with its own part workers,
 * so a 50-file drop opened ~200 requests and the browser parked almost all
 * of them. Now at most CONCURRENT_FILES (3) upload together and the rest
 * stay `pending` ("Queued") until a slot frees.
 *
 * Driven through the real store with PUTs that hang until the test lets
 * them go, so "how many files are moving" is observable, not timing luck.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createFakeIndexedDB } from '@/test/fake-indexeddb'

vi.mock('@/lib/api', async () => {
  const actual = await import('@/lib/api')
  return {
    ApiError: actual.ApiError,
    api: { post: vi.fn(), get: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload: vi.fn() },
  }
})

import { api } from '@/lib/api'

const fake = createFakeIndexedDB()

async function freshStore() {
  vi.resetModules()
  const mod = await import('../upload-store')
  return mod.useUploadStore
}

function file(name: string, bytes = 8) {
  return new File([new Uint8Array(bytes)], name, { type: 'video/quicktime' })
}

/** PUTs that hang until released, keyed by the s3 key the file got. */
let held: Array<{ key: string; release: () => void }> = []

beforeEach(() => {
  vi.clearAllMocks()
  held = []
  fake.data.clear()
  fake.install()
  let n = 0
  ;(api.post as ReturnType<typeof vi.fn>).mockImplementation(
    async (url: string, body: Record<string, unknown>) => {
      if (url.includes('/upload/initiate')) {
        n += 1
        return {
          upload_id: `u-${n}`,
          s3_key: String(body.original_filename),
          asset_id: `a-${n}`,
          version_id: `v-${n}`,
          part_size: 4,
        }
      }
      if (url.includes('/upload/presign-part')) {
        return { presigned_url: `https://s3.invalid/${body.s3_key}?part=${body.part_number}` }
      }
      return {}
    },
  )
  ;(api.get as ReturnType<typeof vi.fn>).mockResolvedValue({})
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (url: string) =>
        new Promise((resolve) => {
          const u = new URL(String(url))
          const part = u.searchParams.get('part')
          held.push({
            key: decodeURIComponent(u.pathname.slice(1)),
            release: () =>
              resolve({
                ok: true,
                status: 200,
                headers: { get: (k: string) => (k === 'ETag' ? `"e-${part}"` : null) },
              }),
          })
        }),
    ),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  fake.uninstall()
})

const settle = async (turns = 10) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setTimeout(r, 0))
}

type Store = Awaited<ReturnType<typeof freshStore>>
const statusOf = (store: Store, name: string) =>
  store.getState().files.find((f) => f.fileName === name)?.status
const uploading = (store: Store) =>
  store.getState().files.filter((f) => f.status === 'uploading').map((f) => f.fileName).sort()

function releaseFile(name: string) {
  for (const h of held.filter((h) => h.key === name)) h.release()
  held = held.filter((h) => h.key !== name)
}

describe('a batch uploads a few files at a time', () => {
  it('starts three and queues the rest', async () => {
    const store = await freshStore()
    const names = ['a.mov', 'b.mov', 'c.mov', 'd.mov', 'e.mov', 'f.mov']
    for (const n of names) store.getState().startUpload(file(n), 'p', n, 'P', null)
    await settle()

    expect(uploading(store)).toEqual(['a.mov', 'b.mov', 'c.mov'])
    for (const n of ['d.mov', 'e.mov', 'f.mov']) expect(statusOf(store, n)).toBe('pending')
    // Only the three running files have parts on the wire.
    expect(new Set(held.map((h) => h.key))).toEqual(new Set(['a.mov', 'b.mov', 'c.mov']))
  })

  it('starts the next queued file when one finishes', async () => {
    const store = await freshStore()
    for (const n of ['a.mov', 'b.mov', 'c.mov', 'd.mov']) {
      store.getState().startUpload(file(n), 'p', n, 'P', null)
    }
    await settle()
    expect(statusOf(store, 'd.mov')).toBe('pending')

    releaseFile('a.mov')
    await settle()

    expect(statusOf(store, 'a.mov')).toBe('processing')
    expect(statusOf(store, 'd.mov')).toBe('uploading')
  })

  it('lets every file of a batch finish', async () => {
    const store = await freshStore()
    const names = Array.from({ length: 8 }, (_, i) => `f${i}.mov`)
    for (const n of names) store.getState().startUpload(file(n), 'p', n, 'P', null)
    for (let round = 0; round < 20; round++) {
      await settle()
      for (const h of held.splice(0)) h.release()
    }
    await settle()
    for (const n of names) expect(statusOf(store, n)).toBe('processing')
  })

  it('cancelling a queued file never starts it and frees nothing it did not hold', async () => {
    const store = await freshStore()
    for (const n of ['a.mov', 'b.mov', 'c.mov', 'd.mov', 'e.mov']) {
      store.getState().startUpload(file(n), 'p', n, 'P', null)
    }
    await settle()
    const d = store.getState().files.find((f) => f.fileName === 'd.mov')!
    store.getState().cancelUpload(d.id)
    await settle()
    expect(statusOf(store, 'd.mov')).toBe('cancelled')

    releaseFile('a.mov')
    await settle()
    // e takes a's slot; d never initiated.
    expect(uploading(store)).toEqual(['b.mov', 'c.mov', 'e.mov'])
    const initiated = (api.post as ReturnType<typeof vi.fn>).mock.calls
      .filter(([url]) => String(url).includes('/upload/initiate'))
      .map(([, body]) => (body as { original_filename: string }).original_filename)
    expect(initiated).not.toContain('d.mov')
  })
})

describe('pausing', () => {
  it('gives the paused file\'s slot to the next one in line', async () => {
    const store = await freshStore()
    for (const n of ['a.mov', 'b.mov', 'c.mov', 'd.mov']) {
      // 32 bytes at 4-byte parts: eight parts, so there is a part boundary
      // after the first four.
      store.getState().startUpload(file(n, 32), 'p', n, 'P', null)
    }
    await settle()
    const a = store.getState().files.find((f) => f.fileName === 'a.mov')!
    store.getState().pauseUpload(a.id)
    // The pause takes effect at the next part boundary.
    releaseFile('a.mov')
    await settle()

    expect(statusOf(store, 'a.mov')).toBe('paused')
    expect(statusOf(store, 'd.mov')).toBe('uploading')
  })

  it('resume wakes every part worker, so the file can finish', async () => {
    const store = await freshStore()
    // 32 bytes at 4-byte parts: eight parts, four workers in flight.
    store.getState().startUpload(file('a.mov', 32), 'p', 'a.mov', 'P', null)
    await settle()
    expect(held.length).toBe(4)
    const a = store.getState().files.find((f) => f.fileName === 'a.mov')!
    store.getState().pauseUpload(a.id)
    releaseFile('a.mov')
    await settle()
    expect(statusOf(store, 'a.mov')).toBe('paused')

    store.getState().resumeUpload(a.id)
    for (let round = 0; round < 10; round++) {
      await settle()
      releaseFile('a.mov')
    }
    await settle()
    // Before the fix only the last-parked worker woke, and the rest hung.
    expect(statusOf(store, 'a.mov')).toBe('processing')
  })
})
