import type { Metadata } from 'next'
import { ClientLibrary } from '@/components/library/client-library'

/** Not for search engines, and the address (which holds the token) is not
 *  passed on to any site a client goes to from here. */
export const metadata: Metadata = {
  title: 'Clips',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default function ClientLibraryPage({ params }: { params: { token: string } }) {
  return <ClientLibrary token={params.token} />
}
