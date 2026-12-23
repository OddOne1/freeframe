'use client'

import * as React from 'react'
import {
  Folder,
  File,
  Download,
  Search,
  ChevronRight,
  ChevronDown,
  Image as ImageIcon,
  Video,
  Music,
  Loader2,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  ArrowLeft,
  X,
} from 'lucide-react'
import { cn, resolveApiMediaUrl } from '@/lib/utils'
import {
  GuestIdentityBadge,
  GuestIdentityPrompt,
} from '@/components/share/guest-identity-prompt'
import { useGuestIdentity } from '@/components/share/use-guest-identity'
import { triggerBrowserDownload } from '@/lib/download'
import { BatchDownloadDialog, type BatchDownloadApi } from '@/components/shared/batch-download-dialog'
import { INDIVIDUAL_DOWNLOAD_LIMIT, type ZipScope } from '@/lib/bulk-download'
import { useFormatBytesOrDash } from '@/hooks/use-byte-units'
import { useMediaQuery, viewportIsXlUp, XL_UP } from '@/hooks/use-media-query'
import { useSessionPreference } from '@/hooks/use-session-preference'
import type {
  SharePermission,
  ShareLinkAppearance,
  FolderShareAssetsResponse,
  FolderShareAssetItem,
  FolderShareSubfolder,
  DownloadVariant,
} from '@/types'
import { ShareFieldsPanel } from './share-fields-panel'
import { useShareSidebar, type FieldsVisibility } from './use-share-sidebar'
import dynamic from 'next/dynamic'
import { useShareStream } from '@/hooks/use-share-versions'
import type { AssetVersion } from '@/types'
import { DownloadMenu } from './download-menu'
import { shareFetch, throwIfThrottled } from '@/lib/share-fetch'

// Loaded only when a link actually has versions to switch between.
const ShareVersions = dynamic(
  () => import('@/components/share/share-versions').then((m) => m.ShareVersions),
  { ssr: false },
)

// ─── Constants ────────────────────────────────────────────────────────────────

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'

// ─── Types ────────────────────────────────────────────────────────────────────

interface FolderShareViewerProps {
  token: string
  shareSession?: string | null
  folderName: string
  title: string
  description: string | null
  createdByName?: string | null
  viewerName?: string | null
  permission: SharePermission
  downloadVariants: DownloadVariant[]
  fieldsVisibility: FieldsVisibility
  showVersions: boolean
  /** §188 — read access to existing comments, separate from `permission`. */
  showComments?: boolean
  appearance: ShareLinkAppearance
  branding: {
    logo_url?: string
    primary_color?: string
    custom_title?: string
    custom_footer?: string
  } | null
  /** §209 — the share link's own expiry, threaded down so the browser can
   *  cap a remembered guest identity at the sooner of 30 days and this. */
  linkExpiresAt?: string | null
  onAssetClick?: (assetId: string) => void
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/* §190 — the local `formatFileSize` that stood here is gone. It was an
   independent second copy of the byte maths, with the same bug as the
   shared one (divide by 1024, label it "MB") plus a "kB" spelling and a
   2-decimal GB that agreed with nothing else in the app. Call sites now
   use `useFormatBytes()`, so there is one implementation and one
   convention. */

function formatDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function formatShortDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function getAssetTypeIcon(assetType: string): React.ElementType {
  switch (assetType) {
    case 'video': return Video
    case 'audio': return Music
    case 'image':
    case 'image_carousel': return ImageIcon
    default: return File
  }
}

function getAssetTypeBadgeLabel(assetType: string): string {
  switch (assetType) {
    case 'image_carousel': return 'Carousel'
    default: return assetType.charAt(0).toUpperCase() + assetType.slice(1)
  }
}

// ─── Viewer-local display preferences (§144) ──────────────────────────────────

/** The three keys the backend's `sort` param accepts (SHARE_SORT_KEYS in
 *  routers/share.py). Kept in step with it deliberately — a fourth option
 *  here would be silently ignored by the server and the list would not
 *  reorder, which reads as a broken control rather than a rejected value. */
type ShareSortKey = 'name' | 'created_at' | 'file_size'
type ShareCardSize = 's' | 'm' | 'l'

const SHARE_SORT_OPTIONS: { value: ShareSortKey; label: string }[] = [
  { value: 'name', label: 'Name' },
  { value: 'created_at', label: 'Date' },
  { value: 'file_size', label: 'Size' },
]
const SHARE_CARD_SIZES: ShareCardSize[] = ['s', 'm', 'l']

function isShareSortKey(v: string): v is ShareSortKey {
  return SHARE_SORT_OPTIONS.some((o) => o.value === v)
}
function isShareCardSize(v: string): v is ShareCardSize {
  return (SHARE_CARD_SIZES as string[]).includes(v)
}

// ─── Download handler ─────────────────────────────────────────────────────────

async function fetchDownloadUrl(token: string, assetId: string, shareSession?: string | null): Promise<string | null> {
  const sp = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : ''
  try {
    const response = await shareFetch(token, `${API_URL}/share/${token}/stream/${assetId}?download=true&variant=raw${sp}`)
    if (!response.ok) return null
    const data = await response.json()
    // Returned RAW. triggerBrowserDownload resolves — resolving here too
    // would double-prefix (§141).
    return data?.url ?? null
  } catch {
    return null
  }
}

async function collectAllAssetsRecursive(
  token: string,
  folderId: string | null,
  shareSession?: string | null,
): Promise<{ id: string; name: string }[]> {
  // Fetch assets + subfolders at this level, then recurse into subfolders.
  const sp = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : ''
  const folderParam = folderId ? `folder_id=${folderId}&` : ''
  try {
    const res = await shareFetch(token, `${API_URL}/share/${token}/assets?${folderParam}page=1&per_page=500${sp}`)
    if (!res.ok) return []
    const data = await res.json() as { assets?: { id: string; name: string }[]; subfolders?: { id: string }[] }
    const items: { id: string; name: string }[] = (data.assets ?? []).map((a) => ({ id: a.id, name: a.name }))
    const subfolders = data.subfolders ?? []
    for (const sub of subfolders) {
      const nested = await collectAllAssetsRecursive(token, sub.id, shareSession)
      items.push(...nested)
    }
    return items
  } catch {
    return []
  }
}

/**
 * Every asset under a folder, for the batch download dialog (§143).
 *
 * Still recursive — "Download All" means the subfolders too — but it now
 * only COLLECTS. The N staggered iframe downloads it used to end with are
 * gone; one server-built zip replaces them, which is what stops the
 * browser's multi-download prompt reappearing per file.
 */
async function collectAllAssetIds(
  token: string,
  folderId: string | null,
  shareSession?: string | null,
): Promise<string[]> {
  const all = await collectAllAssetsRecursive(token, folderId, shareSession)
  return all.map((a) => a.id)
}

// The media proxy returns relative paths — resolve them to absolute URLs
// before rendering as <img src>, since this share viewer isn't behind /api.
function resolveAssetThumbs(assets: FolderShareAssetItem[]): FolderShareAssetItem[] {
  return assets.map((a) => ({ ...a, thumbnail_url: resolveApiMediaUrl(a.thumbnail_url) }))
}

function resolveSubfolderThumbs(subfolders: FolderShareSubfolder[]): FolderShareSubfolder[] {
  return subfolders.map((f) => ({
    ...f,
    thumbnail_urls: (f.thumbnail_urls ?? []).map((u) => resolveApiMediaUrl(u) as string),
  }))
}

// ─── Subfolder Card ───────────────────────────────────────────────────────────

interface SubfolderCardProps {
  subfolder: FolderShareSubfolder
  onClick: (subfolder: FolderShareSubfolder) => void
}

function SubfolderCard({ subfolder, onClick }: SubfolderCardProps) {
  const thumbs = subfolder.thumbnail_urls ?? []

  return (
    <button
      className="group flex flex-col rounded-lg border border-border bg-bg-tertiary overflow-hidden text-left transition-all cursor-pointer hover:border-border-focus hover:bg-bg-hover"
      onClick={() => onClick(subfolder)}
    >
      {/* Thumbnail area */}
      <div className="w-full aspect-[16/10] relative overflow-hidden bg-bg-tertiary">
        {thumbs.length === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <Folder className="h-10 w-10 text-text-tertiary" />
          </div>
        ) : thumbs.length === 1 ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={thumbs[0]}
            alt={subfolder.name}
            className="absolute inset-0 h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
            onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
          />
        ) : (
          <div className={cn(
            'absolute inset-0 grid gap-[1px]',
            thumbs.length === 2 && 'grid-cols-2',
            thumbs.length >= 3 && 'grid-cols-2 grid-rows-2',
          )}>
            {thumbs.slice(0, 4).map((url, i) => (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                key={i}
                src={url}
                alt=""
                className={cn(
                  'h-full w-full object-cover',
                  thumbs.length === 3 && i === 0 && 'row-span-2',
                )}
                onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Info */}
      <div className="px-3 py-2.5">
        <p className="text-sm font-medium text-text-primary truncate">{subfolder.name}</p>
        <p className="text-xs text-text-tertiary mt-0.5">
          {subfolder.item_count} {subfolder.item_count === 1 ? 'Item' : 'Items'}
        </p>
      </div>
    </button>
  )
}

// ─── List row thumbnail with error fallback ───────────────────────────────────

function ListRowThumb({ asset, TypeIcon }: { asset: FolderShareAssetItem; TypeIcon: React.ElementType }) {
  const [imgError, setImgError] = React.useState(false)
  return (
    <div className="h-14 w-14 shrink-0 rounded-md overflow-hidden bg-bg-tertiary flex items-center justify-center">
      {asset.thumbnail_url && !imgError ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={asset.thumbnail_url} alt={asset.name} className="h-full w-full object-cover" onError={() => setImgError(true)} />
      ) : (
        <TypeIcon className="h-6 w-6 text-text-tertiary/60" />
      )}
    </div>
  )
}

// ─── Asset Grid Card (Frame.io style) ────────────────────────────────────────

interface AssetGridCardProps {
  asset: FolderShareAssetItem
  downloadVariants: DownloadVariant[]
  token: string
  shareSession?: string | null
  isSelected: boolean
  onSelect: (asset: FolderShareAssetItem) => void
  onOpen: (asset: FolderShareAssetItem) => void
  aspectClass?: string
  thumbnailScale?: 'fit' | 'fill'
  showCardInfo?: boolean
}

function AssetGridCard({ asset, downloadVariants, token, shareSession, isSelected, onSelect, onOpen, aspectClass = 'aspect-[16/10]', thumbnailScale = 'fill', showCardInfo = true }: AssetGridCardProps) {
  const formatFileSize = useFormatBytesOrDash()
  const TypeIcon = getAssetTypeIcon(asset.asset_type)
  const [imgError, setImgError] = React.useState(false)

  return (
    <div
      className={cn(
        'group flex flex-col rounded-lg border overflow-hidden transition-all cursor-pointer',
        isSelected
          ? 'border-accent/60 ring-1 ring-accent/40'
          : 'border-border hover:border-border-focus',
        'bg-bg-tertiary hover:bg-bg-hover',
      )}
      onClick={() => onSelect(asset)}
      onDoubleClick={() => onOpen(asset)}
    >
      {/* Thumbnail */}
      <div className={cn('w-full relative overflow-hidden bg-bg-tertiary', aspectClass)}>
        {asset.thumbnail_url && !imgError ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={asset.thumbnail_url}
            alt={asset.name}
            className={cn('h-full w-full transition-transform duration-200 group-hover:scale-[1.02]', thumbnailScale === 'fill' ? 'object-cover' : 'object-contain')}
            onError={() => setImgError(true)}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-bg-hover text-text-secondary">
              <TypeIcon className="h-7 w-7" />
            </div>
          </div>
        )}

        {/* Comment count badge — bottom left */}
        {asset.comment_count > 0 && (
          <div className="absolute bottom-2 left-2 flex items-center gap-1 bg-bg-primary/80 backdrop-blur-sm rounded-md px-1.5 py-0.5">
            <MessageSquare className="h-3 w-3 text-text-primary" />
            <span className="text-[10px] font-medium text-text-primary">{asset.comment_count}</span>
          </div>
        )}

        {/* Duration badge — bottom right (video/audio) */}
        {asset.duration_seconds != null && asset.duration_seconds > 0 && (
          <div className="absolute bottom-2 right-2 bg-bg-primary/80 backdrop-blur-sm rounded-md px-1.5 py-0.5">
            <span className="text-[10px] font-medium text-text-primary tabular-nums">
              {formatDuration(asset.duration_seconds)}
            </span>
          </div>
        )}

        {/* Download — §30: which versions, per asset */}
        <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 hover-none:opacity-100 transition-opacity"
             onClick={(e) => e.stopPropagation()}>
          <DownloadMenu
            token={token}
            assetId={asset.id}
            shareSession={shareSession}
            variants={asset.download_variants ?? downloadVariants}
            className="flex items-center justify-center h-6 w-6 rounded-md bg-bg-primary/70 hover:bg-bg-primary/90 text-text-primary backdrop-blur-sm"
          />
        </div>
      </div>

      {/* Info — name, author, date */}
      {showCardInfo && (
        <div className="px-3 py-2.5">
          <p className="text-sm font-medium text-text-primary line-clamp-1">{asset.name}</p>
          <p className="text-xs text-text-tertiary mt-0.5 truncate">
            {asset.uploader_label && <>{asset.uploader_label} &middot; </>}
            {formatShortDate(asset.created_at)}
            {asset.file_size != null && <> &middot; {formatFileSize(asset.file_size)}</>}
          </p>
        </div>
      )}
    </div>
  )
}

// ─── Section Header ──────────────────────────────────────────────────────────

interface SectionHeaderProps {
  label: string
  count: number
  totalSize: string | null
  expanded: boolean
  onToggle: () => void
}

function SectionHeader({ label, count, totalSize, expanded, onToggle }: SectionHeaderProps) {
  return (
    <button className="flex items-center gap-2 py-2 w-full text-left group" onClick={onToggle}>
      <ChevronDown
        className={cn('h-4 w-4 shrink-0 transition-transform text-text-tertiary', !expanded && '-rotate-90')}
      />
      <span className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
        {count} {label}
      </span>
      {totalSize && (
        <span className="text-xs text-text-tertiary">&middot; {totalSize}</span>
      )}
    </button>
  )
}

// ─── Right Panel: Asset Details + Comments ───────────────────────────────────

interface RightPanelProps {
  selectedAsset: FolderShareAssetItem | null
  token: string
  /** §234 D — the comment listing is behind the link's password now. */
  shareSession?: string | null
  permission: SharePermission
  downloadVariants: DownloadVariant[]
  onOpenAsset?: (asset: FolderShareAssetItem) => void
}

interface GuestComment {
  id: string
  body: string
  /**
   * §234 F2 — the author's initials, or their first name on a
   * password-protected link, with a chip colour the SERVER chose. The four
   * fields that used to be read here (`author`, `guest_author`,
   * `guest_name`, `author_name`) carried full names and guest e-mail
   * addresses to whoever held the link and are no longer sent.
   */
  author_label?: string
  /** §234b — the author's initials, on both kinds of link: what goes inside
   *  the colour chip. The label is shown next to it only when it differs,
   *  i.e. on a password-protected link, where it is the first name. */
  author_initials?: string
  author_color?: string
  created_at: string
  timecode_start?: number | null
  /* §234b — `visibility` was here. A share link never returns an internal
     comment now, so there is no field and nothing to mark. */
  replies?: GuestComment[]
}

function RightPanel({ selectedAsset, token, shareSession, permission, downloadVariants, onOpenAsset }: RightPanelProps) {
  const [comments, setComments] = React.useState<GuestComment[]>([])
  const [loadingComments, setLoadingComments] = React.useState(false)
  const [commentRefresh, setCommentRefresh] = React.useState(0)
  const canComment = permission === 'comment' || permission === 'approve'

  React.useEffect(() => {
    if (!selectedAsset) {
      setComments([])
      return
    }
    setLoadingComments(true)
    const sp = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : ''
    shareFetch(token, `${API_URL}/share/${token}/comments?asset_id=${selectedAsset.id}${sp}`)
      .then((r) => (r.ok ? r.json() : Promise.resolve([])))
      .then((data) => setComments(Array.isArray(data) ? data : (data.comments ?? [])))
      .catch(() => setComments([]))
      .finally(() => setLoadingComments(false))
  }, [selectedAsset?.id, token, shareSession, commentRefresh])

  if (!selectedAsset) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center px-6 text-center">
        <div className="h-14 w-14 rounded-full bg-bg-tertiary flex items-center justify-center mb-3">
          <MessageSquare className="h-7 w-7 text-text-tertiary" />
        </div>
        <p className="text-sm font-medium text-text-primary">Select an asset to view comments</p>
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* Asset name header — minimal */}
      <div className="px-4 py-3 border-b border-border shrink-0">
        <h3 className="text-sm font-semibold text-text-primary truncate">{selectedAsset.name}</h3>
      </div>

      {/* Comments section */}
      <div className="flex-1 overflow-y-auto">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between">
          <h4 className="text-xs font-semibold text-text-tertiary uppercase tracking-wider">
            Comments ({comments.length})
          </h4>
        </div>
        <ShareCommentList comments={comments} loading={loadingComments} canComment={canComment} />
      </div>

      {/* Comment input — only in asset viewer, not in folder preview */}
    </div>
  )
}

// ─── Share Comment List (matches project review panel style) ─────────────────

/* §234 F2/F3 — the chip's colour comes from the SERVER, not from a hash of
   the author's name here. Two reasons, and the second is the real one: the
   page no longer receives a name to hash, and a per-link colour is how two
   authors with the same initials stay apart ("MS" and "MS") while one author
   cannot be matched across two different links. `SHARE_CHIP_FALLBACK` is for
   a response that carried no colour at all — an older API, or a parse that
   failed — so a chip still renders. */
const SHARE_CHIP_FALLBACK = '#8b5cf6'

function authorLabel(comment: GuestComment): string {
  return comment.author_label || 'User'
}

function authorColor(comment: GuestComment): string {
  return comment.author_color || SHARE_CHIP_FALLBACK
}

/** §234b — the INITIALS the server sent, which are the same on both kinds
 *  of link. The fallback chain is for a response that carried neither field
 *  (an older API, or a parse that failed): a chip, never a crash. Same rule
 *  as guest-comment-list.tsx's `commentAuthorInitials`. */
function authorInitials(comment: GuestComment): string {
  const initials = comment.author_initials
  if (initials) return initials
  const label = authorLabel(comment)
  return label.length <= 2 ? label.toUpperCase() : label.charAt(0).toUpperCase()
}

interface ShareCommentListProps {
  comments: GuestComment[]
  loading: boolean
  canComment: boolean
  onReply?: (commentId: string) => void
}

function ShareCommentList({ comments, loading, canComment, onReply }: ShareCommentListProps) {
  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin text-text-tertiary" />
      </div>
    )
  }

  if (comments.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 px-6 text-center">
        <MessageSquare className="h-8 w-8 text-text-tertiary mb-2" />
        <p className="text-sm font-medium text-text-primary">No comments yet</p>
        {canComment && <p className="text-xs text-text-tertiary mt-1">Be the first to leave feedback</p>}
      </div>
    )
  }

  return (
    <div className="px-4 py-3 space-y-1">
      {comments.map((comment, i) => {
        const name = authorLabel(comment)
        const initials = authorInitials(comment)
        const color = authorColor(comment)
        return (
          <div key={comment.id} className="py-3 border-b border-border last:border-0">
            {/* Comment header */}
            <div className="flex items-start gap-3">
              <div
                className="h-8 w-8 rounded-full flex items-center justify-center text-xs font-bold text-white shrink-0"
                style={{ backgroundColor: color }}
              >
                {initials}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  {/* §234b — the label beside the chip only when it says
                      something the chip does not: the first name, on a
                      password-protected link. On an open link the two are
                      the same string. */}
                  {initials !== name && (
                    <span className="text-sm font-medium text-text-primary">{name}</span>
                  )}
                  <span className="text-2xs text-text-tertiary">{formatShortDate(comment.created_at)}</span>
                  <span className="ml-auto text-2xs text-text-tertiary">#{i + 1}</span>
                </div>
                <p className="text-sm text-text-secondary mt-1 leading-relaxed">{comment.body}</p>
                {comment.timecode_start != null && (
                  <span className="inline-flex items-center gap-1 mt-1 text-[10px] text-accent font-mono bg-accent/10 px-1.5 py-0.5 rounded">
                    {Math.floor(comment.timecode_start / 60)}:{String(Math.floor(comment.timecode_start % 60)).padStart(2, '0')}
                  </span>
                )}
                {canComment && onReply && (
                  <button onClick={() => onReply(comment.id)} className="block mt-1.5 text-xs text-text-tertiary hover:text-text-primary transition-colors">
                    Reply
                  </button>
                )}
              </div>
            </div>

            {/* Nested replies */}
            {comment.replies && comment.replies.length > 0 && (
              <div className="ml-11 mt-2 space-y-2 border-l-2 border-border pl-3">
                {comment.replies.map((r) => {
                  const rName = authorLabel(r)
                  const rInitials = authorInitials(r)
                  const rColor = authorColor(r)
                  return (
                    <div key={r.id} className="flex items-start gap-2.5 py-1">
                      <div
                        className="h-6 w-6 rounded-full flex items-center justify-center text-[10px] font-bold text-white shrink-0"
                        style={{ backgroundColor: rColor }}
                      >
                        {rInitials}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          {rInitials !== rName && (
                            <span className="text-xs font-medium text-text-primary">{rName}</span>
                          )}
                          <span className="text-2xs text-text-tertiary">{formatShortDate(r.created_at)}</span>
                        </div>
                        <p className="text-xs text-text-secondary mt-0.5">{r.body}</p>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ─── Share Comment Input ─────────────────────────────────────────────────────

interface ShareCommentInputProps {
  token: string
  assetId: string
  /** §234 D — as on every other share call. */
  shareSession?: string | null
  onCommentPosted: () => void
}

function ShareCommentInput({ token, assetId, shareSession, onCommentPosted }: ShareCommentInputProps) {
  const [body, setBody] = React.useState('')
  const [guestName, setGuestName] = React.useState('')
  const [guestEmail, setGuestEmail] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  // Check if user is logged in
  const isLoggedIn = typeof window !== 'undefined' && !!localStorage.getItem('ff_access_token')

  async function handleSubmit() {
    if (!body.trim()) return
    if (!isLoggedIn && (!guestName.trim() || !guestEmail.trim())) {
      setError('Please enter your name and email')
      return
    }

    setSubmitting(true)
    setError(null)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const accessToken = localStorage.getItem('ff_access_token')
      if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`

      const payload: Record<string, unknown> = { body: body.trim(), asset_id: assetId }
      if (!isLoggedIn) {
        payload.guest_name = guestName.trim()
        payload.guest_email = guestEmail.trim()
      }

      const sp = shareSession ? `?share_session=${encodeURIComponent(shareSession)}` : ''
      const res = await shareFetch(token, `${API_URL}/share/${token}/comment${sp}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.detail || 'Failed to post comment')
      }
      setBody('')
      onCommentPosted()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="border-t border-border p-3 shrink-0 space-y-2">
      {!isLoggedIn && (
        <div className="flex gap-2">
          <input
            type="text"
            value={guestName}
            onChange={(e) => setGuestName(e.target.value)}
            placeholder="Your name"
            className="flex-1 h-8 rounded-md border border-border bg-bg-hover px-2.5 text-xs text-text-primary placeholder:text-text-tertiary outline-none focus:border-accent/50"
          />
          <input
            type="email"
            value={guestEmail}
            onChange={(e) => setGuestEmail(e.target.value)}
            placeholder="Email"
            className="flex-1 h-8 rounded-md border border-border bg-bg-hover px-2.5 text-xs text-text-primary placeholder:text-text-tertiary outline-none focus:border-accent/50"
          />
        </div>
      )}
      <div className="flex gap-2">
        <input
          type="text"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit() } }}
          placeholder="Leave a comment…"
          disabled={submitting}
          className="flex-1 h-8 rounded-md border border-border bg-bg-hover px-2.5 text-sm text-text-primary placeholder:text-text-tertiary outline-none focus:border-accent/50"
        />
        <button
          onClick={handleSubmit}
          disabled={submitting || !body.trim()}
          className="h-8 px-3 rounded-md bg-accent text-text-primary text-xs font-medium hover:bg-accent/90 disabled:opacity-50 transition-colors shrink-0"
        >
          {submitting ? '...' : 'Post'}
        </button>
      </div>
      {error && <p className="text-2xs text-red-400">{error}</p>}
    </div>
  )
}

// ─── Asset Viewer (full-screen media viewer for shared assets) ───────────────

interface AssetViewerProps {
  token: string
  shareSession?: string | null
  asset: FolderShareAssetItem
  permission: SharePermission
  downloadVariants: DownloadVariant[]
  fieldsVisibility: FieldsVisibility
  showComments?: boolean
  linkExpiresAt?: string | null
  onBack: () => void
}

function AssetViewer({ token, shareSession, asset, permission, downloadVariants, fieldsVisibility, showComments, linkExpiresAt, onBack }: AssetViewerProps) {
  // Use the same ReviewProvider as the project review page, but with shareToken
  // This gives us the same video player, image viewer, comment panel, etc.
  return (
    <div className="fixed inset-0 z-50">
      <ShareReviewScreen
        token={token}
        shareSession={shareSession}
        assetId={asset.id}
        assetName={asset.name}
        permission={permission}
        downloadVariants={downloadVariants}
        fieldsVisibility={fieldsVisibility}
        showComments={showComments}
        linkExpiresAt={linkExpiresAt}
        onBack={onBack}
      />
    </div>
  )
}

/** Lazy-imported review components to avoid circular deps */
function ShareReviewScreen({
  token, shareSession, assetId, assetName, permission, downloadVariants, fieldsVisibility, showComments, linkExpiresAt, onBack,
}: {
  token: string; shareSession?: string | null; assetId: string; assetName: string; permission: SharePermission; downloadVariants: DownloadVariant[]; fieldsVisibility: FieldsVisibility; showComments?: boolean; linkExpiresAt?: string | null; onBack: () => void
}) {
  const [ReviewProvider, setProvider] = React.useState<any>(null)
  const [VideoPlayer, setVideoPlayer] = React.useState<any>(null)
  const [ImageViewer, setImageViewer] = React.useState<any>(null)
  const [AudioPlayer, setAudioPlayer] = React.useState<any>(null)
  const [CommentPanel, setCommentPanel] = React.useState<any>(null)
  const [CommentInput, setCommentInput] = React.useState<any>(null)
  const [loaded, setLoaded] = React.useState(false)

  React.useEffect(() => {
    // Dynamic import to avoid SSR issues
    Promise.all([
      import('@/components/review/review-provider'),
      import('@/components/review/video-player'),
      import('@/components/review/image-viewer'),
      import('@/components/review/audio-player'),
      import('@/components/review/comment-panel'),
      import('@/components/review/comment-input'),
    ]).then(([provider, video, image, audio, comments, input]) => {
      setProvider(() => provider.ReviewProvider)
      setVideoPlayer(() => video.VideoPlayer)
      setImageViewer(() => image.ImageViewer)
      setAudioPlayer(() => audio.AudioPlayer)
      setCommentPanel(() => comments.CommentPanel)
      setCommentInput(() => input.CommentInput)
      setLoaded(true)
    })
  }, [])

  if (!loaded || !ReviewProvider) {
    return <div className="flex items-center justify-center h-dvh bg-bg-primary"><Loader2 className="h-8 w-8 animate-spin text-text-tertiary" /></div>
  }

  return (
    <ReviewProvider assetId={assetId} shareToken={token} shareSession={shareSession}>
      <ShareReviewInner
        token={token}
        shareSession={shareSession}
        assetName={assetName}
        permission={permission}
        downloadVariants={downloadVariants}
        fieldsVisibility={fieldsVisibility}
        showComments={showComments}
        linkExpiresAt={linkExpiresAt}
        onBack={onBack}
        VideoPlayer={VideoPlayer}
        ImageViewer={ImageViewer}
        AudioPlayer={AudioPlayer}
        CommentPanel={CommentPanel}
        CommentInput={CommentInput}
      />
    </ReviewProvider>
  )
}

function ShareReviewInner({
  token, shareSession, assetName, permission, downloadVariants, fieldsVisibility, showComments, linkExpiresAt, onBack,
  VideoPlayer, ImageViewer, AudioPlayer, CommentPanel, CommentInput,
}: any) {
  // Import hooks from the review system
  const { useReview } = require('@/components/review/review-provider')
  const { useReviewStore } = require('@/stores/review-store')
  const { useComments } = require('@/hooks/use-comments')

  const { asset, versions, isLoading, comments, refetchComments, addComment } = useReview()
  const { currentVersion, isDrawingMode, focusedCommentId, setCurrentVersion, setFocusedCommentId, setActiveAnnotation } = useReviewStore()
  const [compareOpen, setCompareOpen] = React.useState(false)
  // The asset URL the provider fetched is the latest version's; an older one
  // needs its own.
  const olderVersionId =
    currentVersion && versions?.[0] && currentVersion.id !== versions[0].id ? currentVersion.id : null
  const older = useShareStream(token, asset?.id ?? '', olderVersionId, shareSession)
  const selectVersion = React.useCallback(
    (v: AssetVersion) => {
      setFocusedCommentId?.(null)
      setActiveAnnotation?.(null)
      setCurrentVersion(v)
    },
    [setCurrentVersion, setFocusedCommentId, setActiveAnnotation],
  )
  // Comments start collapsed on a phone so the media gets the screen; the
  // existing toggle in this viewer's own header opens them. On xl+ nothing
  // changes.
  const isWideViewer = useMediaQuery(XL_UP)
  const [sidebarOpen, setSidebarOpen] = React.useState(true)
  React.useEffect(() => { setSidebarOpen(isWideViewer) }, [isWideViewer])
  // §33 — the same decision page.tsx's ShareViewer makes, from the same
  // hook. This file previously showed a Fields tab that rendered nothing
  // and a Comments tab that ignored the permission entirely.
  const sidebar = useShareSidebar({ permission, fieldsVisibility, showComments })
  const { activeTab, setActiveTab } = sidebar
  const [AnnotationOverlay, setAnnotationOverlay] = React.useState<any>(null)
  const [AnnotationCanvas, setAnnotationCanvas] = React.useState<any>(null)

  React.useEffect(() => {
    Promise.all([
      import('@/components/review/annotation-overlay'),
      import('@/components/review/annotation-canvas'),
    ]).then(([overlayMod, canvasMod]) => {
      setAnnotationOverlay(() => overlayMod.AnnotationOverlay)
      setAnnotationCanvas(() => canvasMod.AnnotationCanvas)
    })
  }, [])

  const canComment = permission === 'comment' || permission === 'approve'
  const versionReady = currentVersion?.processing_status === 'ready'

  // ─── Guest identity (§209) ──────────────────────────────────────────────
  //
  // ONE gate for both posting paths. Before §209 there were effectively two
  // and a half: a new comment checked localStorage inline and prompted; a
  // reply was wired to `onSubmitReply={async () => {}}` and posted nothing at
  // all, silently, from the commit that introduced it. Routing both through
  // `useGuestIdentity` is what makes "a reply asks for a name like a comment
  // does" a property of the code rather than of two copies agreeing.
  const isLoggedIn =
    typeof window !== 'undefined' &&
    (() => {
      try {
        return !!localStorage.getItem('ff_access_token')
      } catch {
        // Blocked site data reads as "not signed in", which routes through
        // the guest prompt — the honest fallback, since we cannot know.
        return false
      }
    })()

  const {
    identity: guestIdentity,
    prompting,
    submitAsGuest,
    saveIdentity,
    cancelPrompt,
    forgetIdentity,
  } = useGuestIdentity({
    shareToken: token,
    linkExpiresAt,
    isAuthenticated: isLoggedIn,
  })

  /** Post a top-level comment. Throws on failure — CommentInput surfaces it. */
  const postComment = React.useCallback(
    async (
      body: string,
      timecodeStart?: number,
      timecodeEnd?: number,
      annotationData?: Record<string, unknown>,
    ) => {
      const payload: Record<string, unknown> = { body }
      if (currentVersion?.id) payload.version_id = currentVersion.id
      if (timecodeStart != null) payload.timecode_start = timecodeStart
      if (timecodeEnd != null) payload.timecode_end = timecodeEnd
      if (annotationData) payload.annotation = { drawing_data: annotationData }
      await addComment(payload)
      // Awaited, not fire-and-forget: the reply/comment has to be visible
      // when the composer closes, and a failed refetch should not look like
      // a failed post either. `.catch` kept so a refetch hiccup cannot undo
      // a comment that did land.
      await refetchComments().catch(() => {})
    },
    [addComment, currentVersion, refetchComments],
  )

  /** Post a reply. Same shape, plus the parent — and `parent_id` is the whole
   *  difference, which is why this does not need its own identity check. */
  const postReply = React.useCallback(
    async (parentId: string, body: string) => {
      const payload: Record<string, unknown> = { body, parent_id: parentId }
      if (currentVersion?.id) payload.version_id = currentVersion.id
      await addComment(payload)
      await refetchComments().catch(() => {})
    },
    [addComment, currentVersion, refetchComments],
  )

  if (isLoading || !asset) {
    return <div className="flex items-center justify-center h-dvh bg-bg-primary"><Loader2 className="h-8 w-8 animate-spin text-text-tertiary" /></div>
  }

  return (
    <div className="flex flex-col h-dvh bg-bg-primary text-text-primary">
      {/* Top bar — same style as project review */}
      <div className="flex items-center justify-between border-b border-border px-3 h-12 bg-bg-secondary shrink-0">
        <div className="flex items-center gap-1 min-w-0 flex-1">
          <button onClick={onBack} className="flex items-center justify-center h-7 w-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors shrink-0">
            <ArrowLeft className="h-4 w-4" />
          </button>
          <span className="text-[13px] font-medium text-text-primary truncate">{assetName}</span>
        </div>
        <div className="flex items-center gap-2">
          {versions && versions.length > 1 && currentVersion && (
            <ShareVersions
              token={token}
              shareSession={shareSession}
              asset={asset}
              versions={versions}
              currentId={currentVersion.id}
              onSelect={selectVersion}
              permission={permission}
              showComments={sidebar.showComments}
              linkExpiresAt={linkExpiresAt}
              onCompareOpenChange={setCompareOpen}
            />
          )}
          <DownloadMenu
            token={token}
            assetId={asset.id}
            shareSession={shareSession}
            versionId={versions?.length > 1 ? currentVersion?.id : undefined}
            variants={asset.download_variants ?? downloadVariants}
            iconOnly={false}
            className="flex items-center gap-1.5 h-7 px-3 rounded-md text-xs font-medium text-accent-foreground bg-accent hover:bg-accent-hover transition-colors"
          />
          {sidebar.showSidebar && (
            <button
              onClick={() => setSidebarOpen(v => !v)}
              title={sidebarOpen ? 'Hide comments' : 'Show comments'}
              aria-label={sidebarOpen ? 'Hide comments' : 'Show comments'}
              className="flex items-center justify-center h-8 w-8 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors"
            >
              {sidebarOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
            </button>
          )}
        </div>
      </div>

      {/* Main: viewer + sidebar. Stacks below xl so the media keeps the full
          width on a phone and the comments sit under it, rather than a
          360px pane squeezing the video into a sliver. */}
      <div className="flex flex-col xl:flex-row flex-1 overflow-hidden min-h-0">
        {/* Media viewer — reuses project components */}
        <div className="flex-1 flex flex-col bg-bg-primary overflow-hidden min-w-0">
          {compareOpen ? null : asset.asset_type === 'video' && versionReady && VideoPlayer && (!olderVersionId || older.url) ? (
            <VideoPlayer
              key={olderVersionId ?? 'latest'}
              assetId={asset.id}
              comments={comments}
              className="flex-1"
              initialStreamUrl={olderVersionId ? older.url : (asset as any).stream_url}
              initialAlphaStreamUrl={olderVersionId ? older.alphaUrl : undefined}
              initialPosterUrl={olderVersionId ? older.thumbnailUrl : undefined}
              overlay={
                <>
                  {AnnotationOverlay && <AnnotationOverlay key={focusedCommentId ?? 'none'} />}
                  {isDrawingMode && AnnotationCanvas && <AnnotationCanvas />}
                </>
              }
            />
          ) : asset.asset_type === 'audio' && versionReady && AudioPlayer ? (
            <AudioPlayer asset={asset} version={currentVersion} comments={comments} className="flex-1" />
          ) : (asset.asset_type === 'image' || asset.asset_type === 'image_carousel') && versionReady && ImageViewer ? (
            <div className="relative flex-1 flex items-center justify-center p-4 overflow-hidden">
              <ImageViewer
                asset={asset}
                version={currentVersion}
                annotationCanvas={
                  <>
                    {AnnotationOverlay && <AnnotationOverlay key={focusedCommentId ?? 'none'} />}
                    {isDrawingMode && AnnotationCanvas && <AnnotationCanvas />}
                  </>
                }
              />
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <Loader2 className="h-8 w-8 animate-spin text-text-tertiary" />
            </div>
          )}
        </div>

        {/* Right sidebar — reuses project comment panel */}
        {sidebar.showSidebar && sidebarOpen && (
          <div className="w-full xl:w-[360px] flex flex-col border-t xl:border-t-0 xl:border-l border-border bg-bg-secondary shrink-0 max-h-[45vh] xl:max-h-none overflow-hidden">
            {sidebar.showTabSwitcher && (
            <div className="px-4 pt-3 pb-2 shrink-0">
              <div className="flex items-center bg-bg-tertiary rounded-lg p-0.5">
                <button onClick={() => setActiveTab('comments')} className={`flex-1 py-1.5 text-[13px] font-medium rounded-md transition-all ${activeTab === 'comments' ? 'bg-bg-hover text-text-primary shadow-sm' : 'text-text-tertiary'}`}>
                  Comments
                </button>
                <button onClick={() => setActiveTab('fields')} className={`flex-1 py-1.5 text-[13px] font-medium rounded-md transition-all ${activeTab === 'fields' ? 'bg-bg-hover text-text-primary shadow-sm' : 'text-text-tertiary'}`}>
                  Fields
                </button>
              </div>
            </div>
            )}

            {/* §33 — Fields renders for the first time here; this tab was a
                dead button before, `activeTab === 'fields'` was never
                handled at all. */}
            {activeTab === 'fields' && sidebar.showFields && (
              <ShareFieldsPanel token={token} assetId={asset.id} shareSession={shareSession} />
            )}

            {activeTab === 'comments' && sidebar.showComments && CommentPanel && (
              <>
                <CommentPanel
                  comments={comments}
                  onResolve={() => {}}
                  onDelete={() => {}}
                  onAddReaction={() => {}}
                  onRemoveReaction={() => {}}
                  onReply={() => {}}
                  // §209 — was `async () => {}`. Replying on a share link
                  // posted nothing, silently, from 5ccd764 onwards. It now
                  // goes through the SAME identity gate a new comment does,
                  // and returns the gate's verdict so the composer can tell
                  // "sent" from "waiting for a name" (see InlineReplyInput).
                  onSubmitReply={
                    canComment
                      ? async (parentId: string, body: string) =>
                          submitAsGuest(() => postReply(parentId, body))
                      : undefined
                  }
                />
                {canComment && CommentInput && (
                  <>
                    {guestIdentity && (
                      <GuestIdentityBadge
                        identity={guestIdentity}
                        onForget={forgetIdentity}
                      />
                    )}
                    <CommentInput
                      hideVisibility
                      assetId={asset.id}
                      projectId=""
                      assetType={asset.asset_type}
                      onSubmit={async (body: string, timecodeStart?: number, timecodeEnd?: number, annotationData?: Record<string, unknown>) =>
                        submitAsGuest(() =>
                          postComment(body, timecodeStart, timecodeEnd, annotationData),
                        )
                      }
                    />
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* §209 — one prompt, fronting whichever post is waiting on it. */}
      {prompting && (
        <GuestIdentityPrompt onSave={saveIdentity} onCancel={cancelPrompt} />
      )}
    </div>
  )
}

// ─── Main Component ───────────────────────────────────────────────────────────

export function FolderShareViewer({
  token,
  shareSession,
  folderName,
  title,
  description,
  createdByName,
  viewerName,
  permission,
  downloadVariants,
  fieldsVisibility,
  showVersions: _showVersions,
  showComments,
  appearance,
  branding,
  linkExpiresAt,
  onAssetClick,
}: FolderShareViewerProps) {
  const formatFileSize = useFormatBytesOrDash()
  // Build share_session query param for all API calls
  const sessionParam = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : ''
  const [currentSubfolderId, setCurrentSubfolderId] = React.useState<string | null>(null)
  const [breadcrumbs, setBreadcrumbs] = React.useState<{ id: string; name: string }[]>([])
  const [searchQuery, setSearchQuery] = React.useState('')
  const [foldersExpanded, setFoldersExpanded] = React.useState(true)
  const [assetsExpanded, setAssetsExpanded] = React.useState(true)
  const [panelOpen, setPanelOpen] = React.useState(true)
  // §224 — below `xl` this panel is an overlay drawer, so it starts closed:
  // landing on a share link and finding the file list covered by an empty
  // "select an asset" pane is what §142 was reported for. Once per mount,
  // not on resize — dragging a window narrow must not shut it mid-use.
  React.useEffect(() => {
    if (!viewportIsXlUp()) setPanelOpen(false)
  }, [])
  // Below xl the right panel is not rendered, so "select" has nowhere to
  // show a result. A tap therefore has to open the asset itself — CSS can
  // hide a pane but it cannot rewrite a click handler.
  const isWide = useMediaQuery(XL_UP)

  const [viewingAsset, setViewingAsset] = React.useState<FolderShareAssetItem | null>(null)

  // Set page title
  React.useEffect(() => {
    document.title = title ? `${title} – FreeFrame` : 'FreeFrame'
    return () => { document.title = 'FreeFrame' }
  }, [title])
  const [selectedAsset, setSelectedAsset] = React.useState<FolderShareAssetItem | null>(null)

  const [assets, setAssets] = React.useState<FolderShareAssetItem[]>([])
  const [subfolders, setSubfolders] = React.useState<FolderShareSubfolder[]>([])
  const [total, setTotal] = React.useState(0)
  // Byte total for the whole link, from the API. Distinct from summing
  // `assets`, which only ever holds the pages loaded so far.
  const [totalBytes, setTotalBytes] = React.useState<number | null>(null)
  const [page, setPage] = React.useState(1)
  const [loading, setLoading] = React.useState(true)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const accentColor = appearance.accent_color ?? branding?.primary_color ?? '#6366f1'
  const isDark = appearance.theme !== 'light'

  // §144 — sort and card size are the viewer's own, for this tab only. The
  // creator's `appearance` is the starting point and is never written back:
  // a guest reordering their view must not reorder it for everyone else
  // holding the link. Scoped by token so two share tabs do not share a
  // choice.
  // §143 — "Download All" opens a dialog instead of firing N downloads.
  const [zipOpen, setZipOpen] = React.useState(false)
  const [zipAssetIds, setZipAssetIds] = React.useState<string[]>([])
  // §177 — "Download All" at the link's root is the whole scope; the same
  // button pressed inside a subfolder is exactly one folder and nothing
  // else, which is a different name.
  const [zipScope, setZipScope] = React.useState<ZipScope>('all')
  const [zipFolderName, setZipFolderName] = React.useState<string | undefined>(undefined)
  const [zipAskFormat, setZipAskFormat] = React.useState(false)
  const [collectingZip, setCollectingZip] = React.useState(false)

  const [viewerSort, setViewerSort, sortReady] = useSessionPreference<ShareSortKey>(
    `ff-share-sort:${token}`,
    (appearance.sort_by as ShareSortKey) ?? 'created_at',
    isShareSortKey,
  )
  // No readiness gate needed here, unlike sort: card size is pure CSS,
  // so a one-frame default costs nothing and triggers no request.
  const [viewerCardSize, setViewerCardSize] = useSessionPreference<ShareCardSize>(
    `ff-share-size:${token}`,
    (appearance.card_size as ShareCardSize) ?? 'm',
    isShareCardSize,
  )

  const cardSize = viewerCardSize
  const aspectRatio = appearance.aspect_ratio ?? 'landscape'
  const thumbnailScale = appearance.thumbnail_scale ?? 'fill'
  const showCardInfo = appearance.show_card_info !== false
  const isGridLayout = appearance.layout !== 'list'
  const perPage = 24

  // Grid column classes based on card_size
  const gridCols = cardSize === 's'
    ? 'grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-7'
    : cardSize === 'l'
    ? 'grid-cols-1 sm:grid-cols-2 md:grid-cols-3'
    : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'

  // Aspect ratio class
  const aspectClass = aspectRatio === 'square'
    ? 'aspect-square'
    : aspectRatio === 'portrait'
    ? 'aspect-[3/4]'
    : 'aspect-[16/10]'

  // Apply share link theme (overrides user's global theme on the share page)
  React.useEffect(() => {
    const theme = isDark ? 'dark' : 'light'
    document.documentElement.setAttribute('data-theme', theme)
    return () => {
      // Restore user's theme when leaving share page
      try {
        const stored = JSON.parse(localStorage.getItem('ff-theme') || '{}')
        const userTheme = stored?.state?.theme || 'dark'
        const resolved = userTheme === 'system'
          ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
          : userTheme
        document.documentElement.setAttribute('data-theme', resolved)
      } catch {
        document.documentElement.setAttribute('data-theme', 'dark')
      }
    }
  }, [isDark])

  // Apply accent color via injected <style> tag — more reliable than inline CSS var override
  React.useEffect(() => {
    const styleId = 'ff-share-accent'
    let el = document.getElementById(styleId) as HTMLStyleElement | null
    if (!el) {
      el = document.createElement('style')
      el.id = styleId
      document.head.appendChild(el)
    }
    el.textContent = `:root { --accent: ${accentColor} !important; }`
    return () => {
      document.getElementById(styleId)?.remove()
    }
  }, [accentColor])

  // Whether clicking opens viewer
  // The share half of the batch-download API. The authenticated app passes
  // its own; everything the user sees is shared.
  const zipApi = React.useMemo<BatchDownloadApi>(() => ({
    fetchOptions: async (items) => {
      const r = await shareFetch(token, `${API_URL}/share/${token}/zip/options?${sessionParam.replace(/^&/, '')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, variant: 'raw' }),
      })
      throwIfThrottled(r)
      if (!r.ok) throw new Error('Could not load download options')
      return r.json()
    },
    start: async (items, variant, scope, folderName) => {
      const r = await shareFetch(token, `${API_URL}/share/${token}/zip?${sessionParam.replace(/^&/, '')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, variant, scope, folder_name: folderName ?? null }),
      })
      throwIfThrottled(r)
      if (!r.ok) throw new Error('Could not start the download')
      return r.json()
    },
    // §177 — the "download files individually" branch, offered only for a
    // small enough batch. Same per-asset endpoint the viewer's own download
    // button uses.
    fileUrl: (assetId) => fetchDownloadUrl(token, assetId, shareSession),
    poll: async (exportId) => {
      const r = await shareFetch(token, `${API_URL}/share/${token}/zip/${exportId}?${sessionParam.replace(/^&/, '')}`)
      if (!r.ok) throw new Error('Lost track of the download')
      return r.json()
    },
  }), [token, sessionParam, shareSession])

  async function openZipDialog() {
    setCollectingZip(true)
    try {
      const ids = await collectAllAssetIds(token, currentSubfolderId ?? null, shareSession)
      if (ids.length === 0) return
      if (ids.length === 1) {
        // §177 — one file is not a batch. Zipping it would hand the viewer
        // an archive to unpack for a file they can already see by name.
        triggerBrowserDownload(await fetchDownloadUrl(token, ids[0], shareSession))
        return
      }
      setZipAssetIds(ids)
      // At the link's root this really is everything; one level in, it is
      // that subfolder and nothing else.
      if (currentSubfolderId) {
        setZipScope('single_folder')
        setZipFolderName(currentTitle)
      } else {
        setZipScope('all')
        setZipFolderName(undefined)
      }
      // Above the limit a zip is forced, as before. At or below it, the
      // guest is asked rather than having either answer chosen silently.
      setZipAskFormat(ids.length <= INDIVIDUAL_DOWNLOAD_LIMIT)
      setZipOpen(true)
    } finally {
      setCollectingZip(false)
    }
  }

  const openInViewer = appearance.open_in_viewer !== false
  // One rule for both the grid and the list: on a wide screen a tap selects
  // (the panel shows it), on a narrow one it opens. `open_in_viewer: false`
  // is still honoured — a link configured not to open assets just selects,
  // which on mobile is a no-op rather than a trap.
  const handleAssetActivate = React.useCallback(
    (asset: FolderShareAssetItem) => {
      if (!isWide && openInViewer) setViewingAsset(asset)
      else setSelectedAsset(asset)
    },
    [isWide, openInViewer],
  )

  // Total size across the whole link. `totalBytes` comes from the API and
  // covers every page; summing `assets` only ever described the pages
  // already loaded, so a 2-page link under-reported its own size.
  const totalAssetSize = React.useMemo(() => {
    const sum = totalBytes ?? assets.reduce((acc, a) => acc + (a.file_size ?? 0), 0)
    return sum > 0 ? formatFileSize(sum) : null
  }, [totalBytes, assets])

  // Compute total size of subfolders (approximate from asset sizes)
  const totalFolderSize = React.useMemo(() => {
    // We don't have individual subfolder sizes from the API,
    // just show item count info instead
    return null
  }, [])

  // Sent to the API so paging stays ordered server-side and stable across
  // load-more (§140). Now the VIEWER's choice rather than the link's.
  const sortBy = viewerSort

  // Fetch assets for current folder/page
  React.useEffect(() => {
    // Wait for the stored sort (§144): firing with the creator's default
    // and then re-fetching with the viewer's would double every mount and
    // briefly show the wrong order.
    if (!sortReady) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setPage(1)
    setAssets([])
    setSubfolders([])
    setTotalBytes(null)
    setSelectedAsset(null)

    shareFetch(
      token,
      `${API_URL}/share/${token}/assets?${currentSubfolderId ? `folder_id=${currentSubfolderId}&` : ''}page=1&per_page=${perPage}&sort=${encodeURIComponent(sortBy)}${sessionParam}`,
    )
      .then((r) => {
        if (!r.ok) throw new Error('Failed to load assets')
        return r.json() as Promise<FolderShareAssetsResponse>
      })
      .then((data) => {
        if (cancelled) return
        setAssets(resolveAssetThumbs(data.assets ?? []))
        setSubfolders(resolveSubfolderThumbs(data.subfolders ?? []))
        setTotal(data.total ?? 0)
        setTotalBytes(data.total_size_bytes ?? null)
        setPage(1)
      })
      .catch(() => {
        if (!cancelled) setError('Failed to load contents')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => { cancelled = true }
  }, [token, currentSubfolderId, sortBy, perPage, sessionParam, sortReady])

  async function loadMore() {
    const nextPage = page + 1
    setLoadingMore(true)
    try {
      const r = await shareFetch(
        token,
        `${API_URL}/share/${token}/assets?${currentSubfolderId ? `folder_id=${currentSubfolderId}&` : ''}page=${nextPage}&per_page=${perPage}&sort=${encodeURIComponent(sortBy)}${sessionParam}`,
      )
      if (!r.ok) throw new Error('Failed to load more')
      const data = (await r.json()) as FolderShareAssetsResponse
      setAssets((prev) => [...prev, ...resolveAssetThumbs(data.assets ?? [])])
      if (typeof data.total === 'number') setTotal(data.total)
      if (typeof data.total_size_bytes === 'number') setTotalBytes(data.total_size_bytes)
      setPage(nextPage)
    } catch {
      // silently fail
    } finally {
      setLoadingMore(false)
    }
  }

  function navigateToSubfolder(subfolder: FolderShareSubfolder) {
    setBreadcrumbs((prev) => [...prev, { id: subfolder.id, name: subfolder.name }])
    setCurrentSubfolderId(subfolder.id)
    setSearchQuery('')
  }

  function navigateToBreadcrumb(index: number) {
    if (index === -1) {
      setBreadcrumbs([])
      setCurrentSubfolderId(null)
    } else {
      const crumb = breadcrumbs[index]
      setBreadcrumbs((prev) => prev.slice(0, index + 1))
      setCurrentSubfolderId(crumb.id)
    }
    setSearchQuery('')
  }

  // Client-side search filter. Ordering is NOT redone here — see the fetch
  // effect: the backend now sorts, and re-sorting the accumulated array on
  // every load-more is what reordered already-visible rows when page 2
  // arrived.
  const filteredAssets = React.useMemo(() => {
    // `assets` already arrives in the link's configured order and each page
    // continues the last, so this only narrows — it must never reorder.
    if (!searchQuery.trim()) return assets
    const q = searchQuery.toLowerCase().trim()
    return assets.filter((a) => a.name.toLowerCase().includes(q))
  }, [assets, searchQuery])

  const filteredSubfolders = searchQuery.trim()
    ? subfolders.filter((f) => f.name.toLowerCase().includes(searchQuery.toLowerCase().trim()))
    : subfolders

  // While a search is active the counts describe the matches on screen, not
  // the link — searching is client-side over loaded pages only, so the
  // link-wide total would be answering a different question than the one
  // the user just asked.
  const isSearching = searchQuery.trim().length > 0
  const assetCount = isSearching ? filteredAssets.length : total
  const displayAssetSize = isSearching ? null : totalAssetSize

  const hasMore = assets.length < total && !searchQuery.trim()

  // Summary text
  const summaryParts: string[] = []
  if (subfolders.length > 0) {
    summaryParts.push(`${subfolders.length} Folder${subfolders.length === 1 ? '' : 's'}`)
  }
  if (assetCount > 0) {
    summaryParts.push(`${assetCount} Asset${assetCount === 1 ? '' : 's'}`)
  }
  const summaryText = summaryParts.join(', ')

  // Current folder name for breadcrumb display
  const currentTitle = breadcrumbs.length > 0
    ? breadcrumbs[breadcrumbs.length - 1].name
    : (title || folderName)

  // Asset viewer overlay
  if (viewingAsset) {
    return (
      <AssetViewer
        token={token}
        shareSession={shareSession}
        asset={viewingAsset}
        permission={permission}
        downloadVariants={downloadVariants}
        fieldsVisibility={fieldsVisibility}
        showComments={showComments}
        linkExpiresAt={linkExpiresAt}
        onBack={() => setViewingAsset(null)}
      />
    )
  }

  return (
    <div className="flex-1 min-h-dvh flex flex-col bg-bg-primary text-text-primary">
      {/* ─── Top Bar (Frame.io style) ─────────────────────────────────── */}
      <header className="flex items-center justify-between border-b border-border px-4 h-12 bg-bg-secondary shrink-0">
        {/* Left: viewer profile + breadcrumb */}
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {/* Viewer avatar (logged-in user) or project avatar */}
          {viewerName ? (
            <div className="relative group shrink-0">
              <button className="flex h-7 w-7 items-center justify-center rounded-full text-[10px] font-bold text-text-primary bg-green-600 hover:ring-2 hover:ring-green-400/50 transition-all">
                {viewerName.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase()}
              </button>
              {/* Dropdown */}
              <div className="hidden group-hover:block absolute left-0 top-full mt-1 z-50 w-56 rounded-lg border border-border bg-bg-elevated shadow-xl py-1">
                <div className="px-3 py-2 border-b border-border">
                  <p className="text-sm font-medium text-text-primary">{viewerName}</p>
                </div>
                <button
                  onClick={() => {
                    // Ensure cookie is set from localStorage before navigating
                    if (typeof window !== 'undefined') {
                      const token = localStorage.getItem('ff_access_token')
                      if (token) {
                        document.cookie = `ff_access_token=${token}; path=/; max-age=${60 * 60 * 24 * 7}; SameSite=Lax`
                      }
                      window.location.href = '/projects'
                    }
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-sm text-text-primary hover:bg-bg-tertiary transition-colors"
                >
                  Back to Dashboard
                </button>
                <button
                  onClick={() => {
                    if (typeof window !== 'undefined') {
                      localStorage.removeItem('ff_access_token')
                      localStorage.removeItem('ff_refresh_token')
                      document.cookie = 'ff_access_token=; path=/; max-age=0'
                      window.location.href = '/login'
                    }
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-sm text-red-400 hover:bg-red-500/10 transition-colors"
                >
                  Log out
                </button>
              </div>
            </div>
          ) : branding?.logo_url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={resolveApiMediaUrl(branding.logo_url) ?? undefined}
              alt=""
              className="h-7 w-7 rounded-full object-cover shrink-0"
            />
          ) : (
            <div
              className="flex h-7 w-7 items-center justify-center rounded-full text-[10px] font-bold text-text-primary shrink-0"
              style={{ backgroundColor: accentColor }}
            >
              {(branding?.custom_title ?? folderName ?? 'FF').substring(0, 2).toUpperCase()}
            </div>
          )}

          {/* Breadcrumb */}
          <span className="text-[13px] font-medium text-text-primary truncate">{currentTitle}</span>
        </div>

        {/* Right: Download All + panel toggle */}
        <div className="flex items-center gap-2 shrink-0">
          {downloadVariants.includes('raw') && (
            <button
              className="flex items-center gap-1.5 h-7 px-3 rounded-md text-xs font-medium text-white bg-accent hover:bg-accent-hover transition-colors"
              onClick={openZipDialog}
              disabled={collectingZip}
              title="Downloads the original of every file here"
            >
              <Download className="h-3 w-3" />
              <span className="hidden sm:inline">Download All</span>
            </button>
          )}
          {/* §224 — no longer `hidden xl:flex`. It used to be invisible at
              exactly the widths where the panel it controls had become
              unreachable, which is the reported bug: a toggle that is
              either missing or does nothing. The panel below is now a
              drawer at those widths, so this works everywhere. */}
          <button
            onClick={() => setPanelOpen((v) => !v)}
            data-testid="share-panel-toggle"
            aria-label={panelOpen ? 'Hide panel' : 'Show panel'}
            aria-pressed={panelOpen}
            className="flex items-center justify-center h-7 w-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors hover-none:h-11 hover-none:w-11"
            title={panelOpen ? 'Hide panel' : 'Show panel'}
          >
            {panelOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </button>
        </div>
      </header>

      {/* ─── Content area ──────────────────────────────────────────────── */}
      <div className="flex flex-1 overflow-hidden">
        {/* ─── Left: folder contents ─────────────────────────────────── */}
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Sub-header: title, summary, breadcrumb, search */}
          <div className="border-b border-border px-5 py-4">
            <h1 className="text-lg font-bold text-text-primary leading-tight">{title || folderName}</h1>
            {!loading && (
              <p className="mt-0.5 text-sm text-text-tertiary">
                {createdByName && <>Created by {createdByName} &middot; </>}
                {summaryText || 'Empty folder'}
              </p>
            )}

            {/* Breadcrumb + Search row */}
            <div className="flex items-center gap-3 mt-3 flex-wrap">
              <nav className="flex items-center gap-1 text-sm flex-1 min-w-0">
                <button
                  className={cn(
                    'shrink-0 font-medium hover:underline text-text-secondary hover:text-text-primary',
                    breadcrumbs.length === 0 && 'text-text-primary pointer-events-none',
                  )}
                  onClick={() => navigateToBreadcrumb(-1)}
                >
                  Root
                </button>
                {breadcrumbs.map((crumb, i) => (
                  <React.Fragment key={crumb.id}>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-tertiary" />
                    <button
                      className={cn(
                        'truncate max-w-[160px] hover:underline',
                        i === breadcrumbs.length - 1
                          ? 'text-text-primary font-medium pointer-events-none'
                          : 'text-text-secondary hover:text-text-primary',
                      )}
                      onClick={() => navigateToBreadcrumb(i)}
                      title={crumb.name}
                    >
                      {crumb.name}
                    </button>
                  </React.Fragment>
                ))}
              </nav>

              {/* Viewer's own sort + card size (§144). These change what THIS
                  guest sees and are never written back to the link — the
                  creator's appearance stays the default everyone else gets. */}
              <div className="flex items-center gap-2 shrink-0">
                <label className="sr-only" htmlFor="share-sort">Sort by</label>
                <select
                  id="share-sort"
                  aria-label="Sort by"
                  value={viewerSort}
                  onChange={(e) => setViewerSort(e.target.value as ShareSortKey)}
                  className="h-8 rounded-md border border-border bg-bg-tertiary px-2 text-sm text-text-primary focus:outline-none focus:border-border-focus"
                >
                  {SHARE_SORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>

                {/* Card size is meaningless in list view, where there are no
                    cards to resize — hidden rather than shown inert. */}
                {isGridLayout && (
                  <div
                    role="group"
                    aria-label="Card size"
                    className="hidden sm:flex items-center rounded-md border border-border bg-bg-tertiary p-0.5"
                  >
                    {SHARE_CARD_SIZES.map((size) => (
                      <button
                        key={size}
                        type="button"
                        aria-label={`Card size ${size.toUpperCase()}`}
                        aria-pressed={viewerCardSize === size}
                        onClick={() => setViewerCardSize(size)}
                        className={cn(
                          'h-7 w-7 rounded text-xs font-medium transition-colors',
                          viewerCardSize === size
                            ? 'bg-bg-hover text-text-primary'
                            : 'text-text-tertiary hover:text-text-primary',
                        )}
                      >
                        {size.toUpperCase()}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Search */}
              <div className="relative flex items-center shrink-0">
                <Search className="absolute left-2.5 h-3.5 w-3.5 pointer-events-none text-text-tertiary" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search assets…"
                  className="h-8 w-52 pl-8 pr-3 rounded-md text-sm border bg-bg-tertiary border-border text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-border-focus"
                />
              </div>
            </div>
          </div>

          {/* Main scrollable content */}
          <div className="flex-1 overflow-y-auto px-5 py-5">
            {loading ? (
              <div className="flex items-center justify-center py-24">
                <Loader2 className="h-8 w-8 animate-spin text-text-tertiary" />
              </div>
            ) : error ? (
              <div className="flex items-center justify-center py-24">
                <p className="text-sm text-text-tertiary">{error}</p>
              </div>
            ) : filteredSubfolders.length === 0 && filteredAssets.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-24 gap-3">
                <Folder className="h-12 w-12 text-text-tertiary" />
                <p className="text-sm text-text-tertiary">
                  {searchQuery.trim() ? 'No results found' : 'This folder is empty'}
                </p>
              </div>
            ) : (
              <>
                {/* Subfolders section */}
                {filteredSubfolders.length > 0 && (
                  <section className="mb-6">
                    <SectionHeader
                      label={filteredSubfolders.length === 1 ? 'Folder' : 'Folders'}
                      count={filteredSubfolders.length}
                      totalSize={totalFolderSize}
                      expanded={foldersExpanded}
                      onToggle={() => setFoldersExpanded((v) => !v)}
                    />
                    {foldersExpanded && (
                      <div className={cn('grid gap-3 mt-2', gridCols)}>
                        {filteredSubfolders.map((subfolder) => (
                          <SubfolderCard
                            key={subfolder.id}
                            subfolder={subfolder}
                            onClick={navigateToSubfolder}
                          />
                        ))}
                      </div>
                    )}
                  </section>
                )}

                {/* Assets section */}
                {filteredAssets.length > 0 && (
                  <section>
                    <SectionHeader
                      label={assetCount === 1 ? 'Asset' : 'Assets'}
                      count={assetCount}
                      totalSize={displayAssetSize}
                      expanded={assetsExpanded}
                      onToggle={() => setAssetsExpanded((v) => !v)}
                    />

                    {assetsExpanded && (
                      <>
                        {isGridLayout ? (
                          <div className={cn('grid gap-3 mt-2', gridCols)}>
                            {filteredAssets.map((asset) => (
                              <AssetGridCard
                                key={asset.id}
                                asset={asset}
                                downloadVariants={downloadVariants}
                                token={token}
                                shareSession={shareSession}
                                isSelected={selectedAsset?.id === asset.id}
                                onSelect={handleAssetActivate}
                                onOpen={openInViewer ? setViewingAsset : () => {}}
                                aspectClass={aspectClass}
                                thumbnailScale={thumbnailScale}
                                showCardInfo={showCardInfo}
                              />
                            ))}
                          </div>
                        ) : (
                          <div className="mt-2 rounded-lg border border-border overflow-hidden">
                            {/* Column headers */}
                            <div className="flex items-center gap-4 px-1 py-2 border-b border-border bg-bg-secondary/50 text-[10px] text-text-tertiary font-medium uppercase tracking-wider">
                              <div className="h-14 w-14 shrink-0" />
                              <div className="flex-1 min-w-0">Name</div>
                              <div className="hidden sm:block w-24 text-right shrink-0">Size</div>
                              <div className="hidden sm:block w-28 shrink-0">Date</div>
                              {downloadVariants.length > 0 && <div className="w-7 shrink-0" />}
                            </div>
                            {filteredAssets.map((asset, i) => {
                              const TypeIcon = getAssetTypeIcon(asset.asset_type)
                              return (
                                <div
                                  key={asset.id}
                                  className={cn(
                                    'group flex items-center gap-4 py-2 px-1 cursor-pointer transition-colors hover:bg-bg-hover',
                                    selectedAsset?.id === asset.id && 'bg-accent/5',
                                    i !== filteredAssets.length - 1 && 'border-b border-border',
                                  )}
                                  onClick={() => handleAssetActivate(asset)}
                                  onDoubleClick={() => openInViewer && setViewingAsset(asset)}
                                >
                                  {/* Square thumbnail */}
                                  <ListRowThumb asset={asset} TypeIcon={TypeIcon} />
                                  {/* Name + meta */}
                                  <div className="flex-1 min-w-0">
                                    <p className="text-sm font-medium text-text-primary truncate leading-snug">{asset.name}</p>
                                    <p className="text-xs text-text-tertiary mt-0.5 truncate">
                                      {asset.uploader_label && <>{asset.uploader_label} &middot; </>}
                                      {formatShortDate(asset.created_at)}
                                    </p>
                                  </div>
                                  {/* File size */}
                                  <span className="hidden sm:block w-24 text-right text-sm text-text-tertiary tabular-nums shrink-0">
                                    {asset.file_size != null ? formatFileSize(asset.file_size) : '—'}
                                  </span>
                                  {/* Date */}
                                  <span className="hidden sm:block w-28 text-xs text-text-tertiary shrink-0">
                                    {formatDate(asset.created_at)}
                                  </span>
                                  {/* Download */}
                                  <div className="w-7 shrink-0 opacity-0 group-hover:opacity-100 hover-none:opacity-100 transition-all"
                                       onClick={(e) => e.stopPropagation()}>
                                    <DownloadMenu
                                      token={token}
                                      assetId={asset.id}
                                      shareSession={shareSession}
                                      variants={asset.download_variants ?? downloadVariants}
                                      className="flex items-center justify-center h-7 w-7 rounded text-text-tertiary hover:text-text-primary"
                                    />
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )}

                        {/* Load more */}
                        {hasMore && (
                          <div className="flex justify-center mt-6">
                            <button
                              onClick={loadMore}
                              disabled={loadingMore}
                              className="flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-medium border border-border text-text-primary hover:bg-bg-tertiary hover:border-border-focus disabled:opacity-50 transition-colors"
                            >
                              {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
                              {loadingMore ? 'Loading…' : 'Load more'}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </section>
                )}
              </>
            )}
          </div>

          {/* Footer */}
          <footer className="border-t border-border px-5 py-3 shrink-0">
            <div className="flex items-center justify-between">
              {branding?.custom_footer ? (
                <p className="text-xs text-text-tertiary">{branding.custom_footer}</p>
              ) : (
                <span />
              )}
              {!loading && (
                <p className="text-xs tabular-nums text-text-tertiary">
                  {assetCount + filteredSubfolders.length} item
                  {assetCount + filteredSubfolders.length === 1 ? '' : 's'}
                </p>
              )}
            </div>
          </footer>
        </div>

        {/* §175/§177 — this surface has exactly one trigger, the "Download
            All" button above, and it collects every downloadable asset at
            the level being viewed (subfolders included). There is no
            multi-select here, so the scope is only ever the whole link or
            the one subfolder the viewer has navigated into. */}
        <BatchDownloadDialog
          open={zipOpen}
          onOpenChange={setZipOpen}
          assetIds={zipAssetIds}
          api={zipApi}
          scope={zipScope}
          folderName={zipFolderName}
          askFormat={zipAskFormat}
          title="Download all"
        />

        {/* ─── Right Panel ───────────────────────────────────────────── */}
        {/* §224 — ONE element: a right-hand drawer over a scrim below `xl`,
            the same in-flow 320px column at `xl`+.
            §142's fix was `hidden xl:flex`, which solved the 390px squeeze
            (a 320px pane left the asset list ~70px wide) by removing the
            panel outright — so below 1280px there was no way to see an
            asset's comments or fields at all. A drawer keeps §142's
            guarantee (the list is never squeezed) without that cost. */}
        {panelOpen && (
          <div
            data-testid="share-panel-scrim"
            className="fixed inset-0 z-30 bg-black/50 xl:hidden"
            onClick={() => setPanelOpen(false)}
          />
        )}
        {panelOpen && (
          <div
            data-testid="share-right-panel"
            className="fixed inset-y-0 right-0 z-40 flex w-[320px] max-w-[90vw] flex-col overflow-hidden border-l border-border bg-bg-secondary shadow-2xl xl:static xl:z-auto xl:w-[320px] xl:max-w-none xl:shrink-0 xl:shadow-none"
          >
            <button
              onClick={() => setPanelOpen(false)}
              aria-label="Close panel"
              className="absolute right-1 top-1 z-10 flex h-11 w-11 items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-bg-hover hover:text-text-primary xl:hidden"
            >
              <X className="h-4 w-4" />
            </button>
            <RightPanel
              selectedAsset={selectedAsset}
              token={token}
              shareSession={shareSession}
              permission={permission}
              downloadVariants={downloadVariants}
              onOpenAsset={setViewingAsset}
            />
          </div>
        )}
      </div>
    </div>
  )
}
