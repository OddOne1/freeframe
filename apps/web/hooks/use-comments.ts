'use client'

import useSWR, { mutate as globalMutate } from 'swr'
import { api } from '@/lib/api'
import { fetchShareComments, postShareComment } from '@/lib/share-comments'
import type { Comment, Annotation, CommentReaction } from '@/types'

// ─── Extended comment type with nested data ───────────────────────────────────

export interface CommentWithReplies extends Comment {
  replies: CommentWithReplies[]
  annotation: Annotation | null
  reactions: CommentReaction[]
  author: {
    id: string
    name: string
    avatar_url: string | null
  } | null
  guest_author: {
    id: string
    name: string
    email: string
  } | null
}

interface CreateCommentPayload {
  body: string
  version_id?: string
  timecode_start?: number
  timecode_end?: number
  annotation?: {
    drawing_data: Record<string, unknown>
    frame_number?: number
    carousel_position?: number
  }
  parent_id?: string
  visibility?: string
}

function buildSWRKey(assetId: string | null, versionId: string | null): string | null {
  if (!assetId || !versionId) return null
  return `/assets/${assetId}/comments?version_id=${versionId}`
}

/** Set when the comments belong to a share link rather than the signed-in app. */
export interface ShareCommentAccess {
  token: string
  shareSession?: string | null
  showComments: boolean
  /** The guest name gate: runs `work`, now or after asking who is posting. */
  submit: (work: () => Promise<void>) => Promise<boolean>
}

export function useComments(assetId: string | null, versionId: string | null, share?: ShareCommentAccess) {
  const appKey = buildSWRKey(assetId, versionId)
  const swrKey = !share
    ? appKey
    : appKey && share.showComments
      ? `share:${share.token}:${share.shareSession ?? ''}:${appKey}`
      : null

  const { data, error, isLoading, mutate } = useSWR<CommentWithReplies[]>(
    swrKey,
    (key: string) =>
      share
        ? (fetchShareComments(share.token, assetId!, versionId, share.shareSession) as Promise<CommentWithReplies[]>)
        : api.get<CommentWithReplies[]>(key),
    {
      revalidateOnFocus: false,
    },
  )

  const comments = data ?? []

  // ─── Create comment ─────────────────────────────────────────────────────────

  async function createComment(
    body: string,
    timecodeStart?: number,
    timecodeEnd?: number,
    annotationData?: Record<string, unknown>,
    parentId?: string,
    visibility?: string,
    mentionUserIds?: string[],
  ): Promise<CommentWithReplies> {
    if (!assetId) throw new Error('No asset selected')
    if (!versionId) throw new Error('No version selected')

    const payload: CreateCommentPayload = { body, version_id: versionId }
    if (timecodeStart !== undefined) payload.timecode_start = timecodeStart
    if (timecodeEnd !== undefined) payload.timecode_end = timecodeEnd
    if (annotationData) payload.annotation = { drawing_data: annotationData }
    if (parentId) payload.parent_id = parentId
    if (visibility) payload.visibility = visibility
    if (mentionUserIds?.length) (payload as any).mention_user_ids = mentionUserIds

    const endpoint = parentId
      ? `/assets/${assetId}/comments/${parentId}/replies`
      : `/assets/${assetId}/comments`

    const newComment = await api.post<CommentWithReplies>(endpoint, payload)
    await mutate()
    return newComment
  }

  /** Post through the share link. Resolves false while the name prompt is up. */
  async function createShareComment(payload: Omit<CreateCommentPayload, 'version_id'>): Promise<boolean> {
    if (!share || !assetId || !versionId) throw new Error('No version selected')
    return share.submit(async () => {
      await postShareComment(share.token, assetId, { ...payload, version_id: versionId }, share.shareSession)
      await mutate()
    })
  }

  // ─── Resolve comment ─────────────────────────────────────────────────────────

  async function resolveComment(commentId: string): Promise<void> {
    await api.post(`/comments/${commentId}/resolve`)
    await mutate()
  }

  // ─── Delete comment ──────────────────────────────────────────────────────────

  async function deleteComment(commentId: string): Promise<void> {
    await api.delete(`/comments/${commentId}`)
    await mutate()
  }

  // ─── Reactions ───────────────────────────────────────────────────────────────

  async function addReaction(commentId: string, emoji: string): Promise<void> {
    await api.post(`/comments/${commentId}/react`, { emoji })
    await mutate()
  }

  async function removeReaction(commentId: string, emoji: string): Promise<void> {
    await api.post(`/comments/${commentId}/react`, { emoji })
    await mutate()
  }

  return {
    comments,
    isLoading,
    error,
    mutate,
    createComment,
    createShareComment,
    resolveComment,
    deleteComment,
    addReaction,
    removeReaction,
  }
}
