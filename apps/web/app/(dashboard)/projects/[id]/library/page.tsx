import { redirect } from 'next/navigation'

/** The library was a page of its own once; old links land on its tab. */
export default function LibraryPage({ params }: { params: { id: string } }) {
  redirect(`/projects/${params.id}/snippets?tab=library`)
}
