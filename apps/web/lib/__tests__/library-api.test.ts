import { describe, expect, it } from 'vitest'
import { NextRequest } from 'next/server'
import { middleware } from '../../middleware'
import { clipQuery, suggestPassword } from '../library-api'

describe('library api', () => {
  it('leaves defaults out of the address', () => {
    expect(clipQuery({ q: '  ', sort: 'relevance', page: 1 })).toBe('')
    expect(clipQuery({ q: ' a&b ', speaker: 'Zoë', sort: 'title', page: 2 })).toBe('?q=a%26b&speaker=Zo%C3%AB&sort=title&page=2')
  })

  it('suggests a different, readable password each time', () => {
    const many = Array.from({ length: 200 }, suggestPassword)
    expect(new Set(many).size).toBe(200)
    for (const p of many) expect(p).toMatch(/^[a-km-np-z2-9]{4}(-[a-km-np-z2-9]{4}){2}$/)
  })

  it('lets a client page through without a login, but not the team library', async () => {
    const go = (path: string) =>
      middleware(new NextRequest(`http://localhost:3000${path}`, { headers: { cookie: 'ff_setup_done=1' } }))
    expect((await go('/clips/some-token')).headers.get('location')).toBeNull()
    expect((await go('/library')).headers.get('location')).toContain('/login')
  })
})
