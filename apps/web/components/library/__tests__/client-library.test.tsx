import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClientLibrary } from '../client-library'

const TOKEN = 'tok_0123456789abcdefghij'
const CLIP = {
  id: 'c1', title: 'River talk', speaker: 'Anna', topics: [], transcript: 'We talk about rivers.',
  length_ms: 5000, in_ms: 1000, out_ms: 4000, lists: [], match: null, stream_url: '/library/shared/t/media/clip/c1?m=x',
  thumbnail_url: null,
}
const PAGE = { total: 1, page: 1, page_size: 24, items: [CLIP], facets: { speakers: [], topics: [], lists: [] } }

let answers: Record<string, () => [number, unknown]>
let calls: { path: string; init: RequestInit }[]

beforeEach(() => {
  sessionStorage.clear()
  calls = []
  answers = {
    '': () => [200, { requires_password: true }],
    '/unlock': () => [200, { session: 's1' }],
    '/info': () => [200, { name: 'Festival', allow_download: false, allow_trim: false }],
    '/clips': () => [200, PAGE],
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.split(TOKEN)[1]
    calls.push({ path, init })
    const [status, body] = answers[path]()
    return { ok: status < 400, status, json: async () => body } as Response
  }))
})
afterEach(() => vi.unstubAllGlobals())

const open = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ClientLibrary token={TOKEN} />
    </SWRConfig>,
  )
async function enter(password: string) {
  fireEvent.change(await screen.findByLabelText('Password'), { target: { value: password } })
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
}

describe('the client page', () => {
  it('asks for the password, then shows the clips and sends only the session header', async () => {
    open()
    await enter(' right-one ')
    await screen.findByText('River talk')
    expect(JSON.parse(calls.find((c) => c.path === '/unlock')!.init.body as string)).toEqual({ password: 'right-one' })
    const clips = calls.find((c) => c.path === '/clips')!
    expect(clips.init.headers).toEqual({ 'X-Library-Session': 's1' })
    expect(clips.init.credentials).toBe('omit')
  })

  it('stays on the form when the password is wrong', async () => {
    answers['/unlock'] = () => [403, { detail: 'That password is not right.' }]
    open()
    await enter('wrong-one')
    await screen.findByText('That password is not right.')
    expect(sessionStorage.length).toBe(0)
  })

  it('says a dead link is dead without asking for a password', async () => {
    answers[''] = () => [404, { detail: 'x' }]
    open()
    await screen.findByText('This link does not work any more')
    expect(screen.queryByLabelText('Password')).toBeNull()
  })

  it('forgets a refused session and asks again', async () => {
    sessionStorage.setItem(`ff_library_${TOKEN}`, 'old')
    answers['/info'] = () => [401, { detail: 'x' }]
    open()
    await screen.findByLabelText('Password')
    await waitFor(() => expect(sessionStorage.length).toBe(0))
  })

  it('offers neither trimming nor downloading when the link does not', async () => {
    open()
    await enter('right-one')
    fireEvent.click(await screen.findByRole('button', { name: /River talk/ }))
    await screen.findByRole('dialog')
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
    expect(screen.queryByLabelText('Start of the clip')).toBeNull()
  })
})
