/**
 * Project invites can be accepted or declined straight from the bell,
 * not only from the email.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const markAsRead = vi.fn(() => Promise.resolve())
let storeValue: Record<string, unknown> = {}
vi.mock('@/stores/notification-store', () => ({
  useNotificationStore: () => storeValue,
}))
const post = vi.fn((..._args: unknown[]) => Promise.resolve({}))
vi.mock('@/lib/api', () => ({ api: { post: (...a: unknown[]) => post(...a) } }))

import { NotificationDrawer } from '../notification-drawer'

function invite(status: 'pending' | 'accepted' | 'declined') {
  return {
    id: 'n1', user_id: 'u1', comment_id: null, asset_id: null, project_id: 'p1',
    type: 'project_invite' as const, read: status !== 'pending', created_at: '2024-01-01T00:00:00Z',
    asset_name: null, actor_name: 'Ada', comment_preview: 'Join us', project_name: 'Film',
    invite_id: 'i1', invite_status: status, invite_role: 'editor' as const,
  }
}

function withNotifications(...ns: unknown[]) {
  storeValue = {
    markAsRead,
    markAllRead: vi.fn(() => Promise.resolve()),
    notifications: ns,
    unreadCount: 1,
    isLoading: false,
    fetchNotifications: vi.fn(),
  }
}

beforeEach(() => {
  markAsRead.mockClear()
  post.mockClear()
})

describe('a project invite in the bell', () => {
  it('says who invited you to what, with the message', () => {
    withNotifications(invite('pending'))
    render(<NotificationDrawer open onClose={vi.fn()} />)
    expect(screen.getByText('Ada invited you to Film as editor')).toBeInTheDocument()
    expect(screen.getByText('Join us')).toBeInTheDocument()
  })

  it('declines without leaving the drawer', async () => {
    withNotifications(invite('pending'))
    render(<NotificationDrawer open onClose={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }))
    expect(post).toHaveBeenCalledWith('/me/project-invites/i1/decline')
    expect(await screen.findByText('Declined')).toBeInTheDocument()
    expect(markAsRead).toHaveBeenCalledWith('n1')
  })

  it('accepts', async () => {
    withNotifications(invite('pending'))
    render(<NotificationDrawer open onClose={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }))
    expect(post).toHaveBeenCalledWith('/me/project-invites/i1/accept')
  })

  it('offers no buttons once answered', () => {
    withNotifications(invite('accepted'))
    render(<NotificationDrawer open onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.getByText(/Open project/)).toBeInTheDocument()
  })
})
