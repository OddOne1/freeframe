'use client'

import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Columns2 } from 'lucide-react'
import { CompareOverlay } from '@/components/review/compare/compare-overlay'
import { CompareVersionSelect } from '@/components/review/compare/compare-version-select'
import { ReviewProvider } from '@/components/review/review-provider'
import { GuestIdentityPrompt } from '@/components/share/guest-identity-prompt'
import { useGuestIdentity } from '@/components/share/use-guest-identity'
import { canCompare } from '@/lib/compare-time'
import type { AssetResponse, AssetVersion, SharePermission } from '@/types'

const COMPARE_PARAMS = ['compare', 'compareRight', 'mode', 'offA', 'offB']

export interface ShareVersionsProps {
  token: string
  shareSession?: string | null
  asset: { id: string; name: string; asset_type: string }
  /** Ready versions, newest first. Renders nothing below two. */
  versions: AssetVersion[]
  currentId: string
  onSelect: (version: AssetVersion) => void
  permission: SharePermission
  /** A link with comments turned off shows none in compare either. */
  showComments: boolean
  linkExpiresAt?: string | null
  /** The viewer underneath unmounts its player while compare covers it, so no
   *  third video keeps playing behind it. */
  onCompareOpenChange: (open: boolean) => void
  /** For a viewer with no ReviewProvider of its own (the single-asset page):
   *  compare's comment composer needs one. */
  standalone?: boolean
}

/** Version switcher and two-version compare for a share link. */
export function ShareVersions({
  token,
  shareSession,
  asset,
  versions,
  currentId,
  onSelect,
  permission,
  showComments,
  linkExpiresAt,
  onCompareOpenChange,
  standalone = false,
}: ShareVersionsProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const [isAuthenticated, setAuthenticated] = React.useState(false)
  React.useEffect(() => {
    try {
      setAuthenticated(!!localStorage.getItem('ff_access_token'))
    } catch {}
  }, [])
  const { prompting, submitAsGuest, saveIdentity, cancelPrompt } = useGuestIdentity({
    shareToken: token,
    linkExpiresAt,
    isAuthenticated,
  })

  const current = versions.find((v) => v.id === currentId) ?? null
  const comparable = canCompare(asset.asset_type, versions)
  const open = Boolean(searchParams.get('compare')) && comparable && current !== null

  React.useEffect(() => {
    onCompareOpenChange(open)
  }, [open, onCompareOpenChange])

  const replace = (mutate: (p: URLSearchParams) => void) => {
    const p = new URLSearchParams(searchParams.toString())
    mutate(p)
    router.replace(`${pathname}?${p.toString()}`, { scroll: false })
  }

  const openCompare = () => {
    if (!current) return
    // The version before the one on screen; from the oldest, the one after it.
    const older = versions.find((v) => v.version_number < current.version_number)
    const other = older ?? [...versions].reverse().find((v) => v.id !== current.id)
    if (!other) return
    replace((p) => {
      p.set('compare', (older ? other : current).id)
      p.set('compareRight', (older ? current : other).id)
    })
  }

  if (versions.length < 2 || !current) return null

  const overlay = open && (
    <CompareOverlay
      asset={{ ...asset, project_id: '' } as AssetResponse}
      versions={versions}
      rightVersion={current}
      onRightVersionChange={onSelect}
      onClose={() => replace((p) => COMPARE_PARAMS.forEach((k) => p.delete(k)))}
      canComment={permission === 'comment' || permission === 'approve'}
      share={{ token, shareSession, showComments, submit: submitAsGuest }}
    />
  )

  return (
    <>
      <CompareVersionSelect
        testId="share-version-select"
        versions={versions}
        value={current.id}
        accentClass="text-text-primary"
        align="end"
        onChange={onSelect}
      />
      {comparable && (
        <button
          type="button"
          onClick={openCompare}
          aria-label="Compare versions"
          className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-[13px] text-text-secondary hover:bg-bg-hover"
        >
          <Columns2 className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Compare</span>
        </button>
      )}
      {open && (
        <div className="text-left text-text-primary">
          {standalone ? (
            <ReviewProvider assetId={asset.id} shareToken={token} shareSession={shareSession}>
              {overlay}
            </ReviewProvider>
          ) : (
            overlay
          )}
        </div>
      )}
      {prompting && <GuestIdentityPrompt onSave={saveIdentity} onCancel={cancelPrompt} />}
    </>
  )
}
