"use client";

import Link from "next/link";
import useSWR from "swr";
import { snippetFetcher, snippetKeys } from "@/lib/snippet-api";
import type { SnippetOtherResponse, SnippetSearchParams } from "@/types";

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor(s / 60) % 60).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * Below SocialSnippet's results: what the query finds in the project's other
 * transcripts. These are not clips, so a row only opens the file there.
 */
export function OtherProjectFiles({ projectId, query }: { projectId: string; query: SnippetSearchParams }) {
  const { data, error } = useSWR<SnippetOtherResponse>(
    snippetKeys.otherFiles(projectId, query),
    snippetFetcher,
    { shouldRetryOnError: false },
  );
  if (error) return <p className="text-xs text-text-tertiary">Could not search the other project files.</p>;
  if (!data?.items.length) return null;
  return (
    <section aria-label="Other project files" className="space-y-2 border-t border-border pt-5">
      <h2 className="text-base font-semibold text-text-primary">Other project files</h2>
      <ul className="divide-y divide-border rounded-md border border-border">
        {data.items.map((hit) => (
          <li key={hit.id}>
            <Link
              href={`/projects/${projectId}/assets/${hit.asset_id}?t=${hit.start_ms / 1000}`}
              className="block px-3 py-2 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-text-tertiary">
                <span className="text-sm font-medium text-text-primary">{hit.asset_name}</span>
                <span className="tabular-nums">{clock(hit.start_ms)}</span>
                {hit.speaker && <span>{hit.speaker.name}</span>}
                {hit.match === "meaning" && <span>Close in meaning</span>}
              </span>
              <span className="mt-0.5 line-clamp-2 text-sm text-text-secondary">{hit.quote}</span>
            </Link>
          </li>
        ))}
      </ul>
      {data.more && (
        <p className="text-xs text-text-tertiary">Showing the best {data.items.length}. Add a word to narrow it down.</p>
      )}
    </section>
  );
}
