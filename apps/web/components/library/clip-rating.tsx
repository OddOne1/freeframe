'use client'

/** The stars of one saved clip: the viewer's own vote, and everybody's average. */
import * as React from 'react'
import { StarRating } from '@/components/shared/star-rating'
import { Input } from '@/components/ui/input'
import type { BaseClip, Rating } from '@/lib/library-api'
import { errorText } from './clip-dialog'

export const ratingLabel = (r: Pick<Rating, 'rating' | 'votes'>) =>
  r.votes ? `${r.rating} · ${r.votes} ${r.votes === 1 ? 'vote' : 'votes'}` : 'No votes yet'

export function ClipRating({
  clip,
  vote,
  voter,
}: {
  clip: BaseClip
  vote: (stars: number, name: string) => Promise<Rating>
  /** Only for a client: the name they vote under, asked for once. */
  voter?: { name: string; setName: (name: string) => void }
}) {
  const [state, setState] = React.useState<Rating>(clip)
  const [name, setName] = React.useState(voter?.name ?? '')
  const [error, setError] = React.useState<string | null>(null)

  async function choose(stars: number) {
    const who = name.trim()
    if (voter && !who) return setError('Type your name first, then pick the stars.')
    setError(null)
    try {
      // Pressing your own number of stars again takes the vote back.
      setState(await vote(stars === state.my_stars ? 0 : stars, who))
      voter?.setName(who)
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <section aria-label="Stars" className="space-y-1.5">
      <h3 className="text-2xs font-semibold uppercase tracking-wider text-text-tertiary">Your stars</h3>
      {voter && !voter.name && (
        <Input aria-label="Your name" placeholder="Your name" autoComplete="name" maxLength={80}
          value={name} onChange={(e) => setName(e.target.value)} />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <StarRating value={state.my_stars} onChange={choose} />
        <span className="text-xs tabular-nums text-text-secondary">{ratingLabel(state)}</span>
      </div>
      {voter?.name && <p className="text-xs text-text-tertiary">Voting as {voter.name}</p>}
      {error && <p role="alert" className="text-sm text-status-error">{error}</p>}
    </section>
  )
}
