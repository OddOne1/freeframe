import useSWR from 'swr'
import { libraryApi } from '@/lib/library-api'

/**
 * Whether the project's library holds anything. Asked only where SocialSnippet
 * is switched off: saved clips stay reachable there, and a project that never
 * saved one looks as it did.
 */
export function useHasSavedClips(projectId: string, ask: boolean) {
  const { data, error } = useSWR(
    ask ? `/library/has-clips/${projectId}` : null,
    () => libraryApi.clips(projectId, {}),
    { shouldRetryOnError: false },
  )
  return { hasSaved: (data?.total ?? 0) > 0, loading: ask && !data && !error }
}
