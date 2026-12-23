"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "@/lib/api";
import { fetchShareComments, postShareComment } from "@/lib/share-comments";
import { fetchShareVersions } from "@/hooks/use-share-versions";
import { shareFetch } from "@/lib/share-fetch";
import { useReviewStore } from "@/stores/review-store";
import type { AssetResponse, AssetVersion, Comment } from "@/types";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CreateCommentPayload {
  body: string;
  version_id?: string;
  parent_id?: string;
  timecode_start?: number;
  timecode_end?: number;
  annotation?: { drawing_data: Record<string, unknown> };
}

interface ReviewContextValue {
  assetId: string;
  asset: AssetResponse | null;
  shareToken?: string;
  shareSession?: string | null;
  versions: AssetVersion[];
  comments: Comment[];
  isLoading: boolean;
  error: string | null;
  addComment: (payload: CreateCommentPayload) => Promise<Comment>;
  resolveComment: (commentId: string) => Promise<void>;
  seekTo: (time: number) => void;
  refetchComments: () => Promise<void>;
  refetchVersions: () => Promise<void>;
  pauseVideo: () => void;
  registerPauseHandler: (handler: () => void) => void;
}

// ─── Context ──────────────────────────────────────────────────────────────────

/**
 * Has anything the page RENDERS off the selected version changed?
 *
 * Guards the write above: `setCurrentVersion` with a freshly-parsed object
 * is a new identity for every consumer of the store, and §242's fallback
 * poll re-reads the list every 5s while a version is in flight. Compared
 * field by field for that reason alone.
 */
function versionRowChanged(before: AssetVersion, after: AssetVersion): boolean {
  return (
    before.processing_status !== after.processing_status ||
    (before.failure_stage ?? null) !== (after.failure_stage ?? null) ||
    (before.processing_progress ?? null) !== (after.processing_progress ?? null) ||
    (before.files?.length ?? 0) !== (after.files?.length ?? 0) ||
    (before.files?.[0]?.id ?? null) !== (after.files?.[0]?.id ?? null)
  );
}

const ReviewContext = createContext<ReviewContextValue | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

interface ReviewProviderProps {
  assetId: string;
  shareToken?: string; // If set, uses share token API instead of authenticated API
  shareSession?: string | null;
  children: React.ReactNode;
}

export function ReviewProvider({
  assetId,
  shareToken,
  shareSession,
  children,
}: ReviewProviderProps) {
  const [asset, setAsset] = useState<AssetResponse | null>(null);
  const [versions, setVersions] = useState<AssetVersion[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pauseHandlerRef = useRef<(() => void) | null>(null);

  const { setCurrentAsset, setCurrentVersion, setPlayheadTime } =
    useReviewStore();

  // Track whether component is still mounted to avoid state updates after unmount
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const shareSessionParam = shareSession ? `&share_session=${encodeURIComponent(shareSession)}` : '';

  /**
   * The store's setters, reached through refs rather than depended upon.
   *
   * Their IDENTITY was a dependency of both fetchAsset and the effect below.
   * Under the real zustand store those identities never change, so this was
   * invisible — but for any caller whose store hook returns fresh functions
   * per render, every render rebuilt fetchAsset, which re-ran the effect that
   * calls it, which set state, which rendered again. An unbounded loop:
   * measured at ~8,000 renders in 250ms.
   *
   * It was already latent before §121 and is why adding one more state write
   * here hung a whole test worker — and vitest reports a hung worker as
   * SKIPPED with exit code 0, so six tests silently stopped running while the
   * suite still looked green. Same ref pattern CollapsibleSection already
   * uses for its onChange.
   */
  /**
   * §122 — which asset is on screen RIGHT NOW, for comparison against the
   * asset a given in-flight request was made for.
   *
   * The blank slate from §121 stops a NEW asset being paired with an OLD
   * version, but it cannot stop an OLD request landing late: open A, open B
   * before A answers, and A's response then writes A's version into a page
   * showing B — recreating the same mismatch from the other direction.
   * Responses are not ordered, so every write below is gated on the asset
   * still being the one that was asked for.
   */
  const assetIdRef = useRef(assetId);
  assetIdRef.current = assetId;

  const setCurrentAssetRef = useRef(setCurrentAsset);
  setCurrentAssetRef.current = setCurrentAsset;
  const setCurrentVersionRef = useRef(setCurrentVersion);
  setCurrentVersionRef.current = setCurrentVersion;

  const fetchAsset = useCallback(async () => {
    try {
      let data: AssetResponse;

      if (shareToken) {
        // Share mode: fetch stream info to build a pseudo asset
        const API_URL =
          process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
        const streamRes = await shareFetch(
          shareToken,
          `${API_URL}/share/${shareToken}/stream/${assetId}?_=1${shareSessionParam}`,
        );
        const streamData = streamRes.ok ? await streamRes.json() : null;
        // Build pseudo asset from available data
        data = {
          id: assetId,
          name: streamData?.name || "Asset",
          description: null,
          asset_type: streamData?.asset_type || "image",
          status: "in_review",
          rating: null,
          assignee_id: null,
          folder_id: null,
          due_date: null,
          keywords: [],
          project_id: "",
          created_by: "",
          created_at: "",
          updated_at: "",
          deleted_at: null,
          // Both RAW, not resolved (CLAUDE.md §32, §139). VideoPlayer
          // prepends NEXT_PUBLIC_API_URL itself to any url starting with "/"
          // (resolveStreamUrl), so resolving here as well produced
          // `/api/api/stream/hls/...` and 404'd. The guard against double
          // resolution is `startsWith("/")`, which cannot help: in
          // production NEXT_PUBLIC_API_URL is itself "/api", so a resolved
          // url still starts with "/" and is indistinguishable from a raw
          // one. The only defence is resolving in exactly one place.
          //
          // §32 fixed stream_url this way and left thumbnail_url resolved
          // here — the same bug, in the sibling field, surviving in both
          // branches. Keep them together: an edit that "restores symmetry"
          // by resolving either one here brings it straight back.
          stream_url: streamData?.url ?? undefined,
          thumbnail_url: streamData?.thumbnail_url ?? undefined,
          latest_version: streamData?.version_id
            ? {
                id: streamData.version_id,
                asset_id: assetId,
                version_number: 1,
                processing_status: "ready",
                created_by: "",
                created_at: "",
                deleted_at: null,
                files: [],
              }
            : null,
        } as AssetResponse;
      } else {
        // Normal mode: authenticated API
        // thumbnail_url is left RAW here for the same reason stream_url is
        // above — VideoPlayer resolves it, once. See §139.
        data = await api.get<AssetResponse>(`/assets/${assetId}`);
      }

      if (!mountedRef.current || assetIdRef.current !== assetId) return;
      setAsset(data);
      setCurrentAssetRef.current(data);

      if (!shareToken) {
        // Fetch all versions for the version switcher (not available in share mode)
        const allVersions = await api.get<AssetVersion[]>(
          `/assets/${assetId}/versions`,
        );
        if (!mountedRef.current || assetIdRef.current !== assetId) return;
        setVersions(allVersions ?? []);

        const readyVersion = (allVersions ?? [])
          .sort((a, b) => b.version_number - a.version_number)
          .find((v) => v.processing_status === "ready");
        if (readyVersion) {
          setCurrentVersionRef.current(readyVersion);
        } else if (data.latest_version) {
          setCurrentVersionRef.current(data.latest_version);
        }
      } else {
        // Empty when the link has versions off or there is only one.
        const shared = await fetchShareVersions(shareToken, assetId, shareSession);
        if (!mountedRef.current || assetIdRef.current !== assetId) return;
        setVersions(shared);
        const latest = shared[0] ?? data.latest_version;
        if (latest) setCurrentVersionRef.current(latest);
      }
    } catch (err) {
      if (!mountedRef.current || assetIdRef.current !== assetId) return;
      setError(err instanceof Error ? err.message : "Failed to load asset");
    }
  }, [assetId, shareToken, shareSessionParam]);

  const fetchComments = useCallback(async () => {
    try {
      let data: Comment[];
      if (shareToken) {
        // Share comments are per version: the one selected on screen, or
        // (before one is known) the server's default, the latest.
        const selected = useReviewStore.getState?.()?.currentVersion;
        const versionId = selected?.asset_id === assetId ? selected.id : undefined;
        data = await fetchShareComments(shareToken, assetId, versionId, shareSession);
        // A slow answer for the version just switched away from is dropped.
        const now = useReviewStore.getState?.()?.currentVersion;
        if (versionId && now?.id !== versionId) return;
      } else {
        data = await api.get<Comment[]>(`/assets/${assetId}/comments`);
      }
      if (!mountedRef.current || assetIdRef.current !== assetId) return;
      setComments(data ?? []);
    } catch {
      // Comments failing silently — asset is still viewable
    }
    // §234 D — `shareSessionParam` is a DEPENDENCY, not just a closure
    // capture. The share page sets `shareSession` only once the visitor has
    // answered the password, which is after this provider's first render, so
    // a callback pinned to the first render kept sending the empty param
    // forever. It did not matter while the comment routes had no password
    // gate; now it is the difference between a working panel and a 403.
  }, [assetId, shareToken, shareSessionParam]);

  const refetchComments = useCallback(async () => {
    await fetchComments();
  }, [fetchComments]);

  // Switching version on a share link reloads that version's comments, without
  // putting the whole viewer back into its loading state.
  const selectedVersionId = useReviewStore((s) => s?.currentVersion?.id);
  const shownVersionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!shareToken) return;
    const previous = shownVersionRef.current;
    shownVersionRef.current = selectedVersionId;
    if (!previous || !selectedVersionId || previous === selectedVersionId) return;
    setComments([]);
    fetchComments();
  }, [shareToken, selectedVersionId, fetchComments]);

  const refetchVersions = useCallback(async () => {
    if (shareToken) return;
    try {
      const allVersions = await api.get<AssetVersion[]>(`/assets/${assetId}/versions`);
      // Same §122 gate as fetchAsset: this is now called repeatedly while the
      // page is open (§242), so a slow answer for the PREVIOUS asset landing
      // after a fast one for this asset is no longer hypothetical.
      if (!mountedRef.current || assetIdRef.current !== assetId) return;
      setVersions(allVersions ?? []);

      /**
       * §242 — the SELECTED version's own row, refreshed in place.
       *
       * `currentVersion` is a snapshot taken when it was chosen, and every
       * consumer reads the status off that snapshot: the player renders
       * media only for `processing_status === 'ready'`, the §238 panel
       * reads `failure_stage`. A re-read that updated only the LIST left
       * the dropdown fresh and the page itself stale — the "Processing
       * asset" spinner still up over a version the dropdown already showed
       * as DONE.
       *
       * The same version, by id, with new fields. NOT a re-pick of the
       * newest or the newly-ready one: the user may be mid-comment on v7
       * while v8 lands, and moving them is the one thing §242 must not do.
       * A selected version that is no longer in the list is left alone —
       * the delete flow (§239) already decides where to go in that case.
       */
      const current = useReviewStore.getState().currentVersion;
      if (current) {
        const fresh = (allVersions ?? []).find((v) => v.id === current.id);
        if (fresh && versionRowChanged(current, fresh)) {
          setCurrentVersionRef.current(fresh);
        }
      }
    } catch {
      // ignore
    }
  }, [assetId, shareToken]);

  /**
   * §121 — drop the previous asset's version BEFORE loading the next one.
   *
   * currentVersion lives in a global store, and fetchAsset sets the new asset
   * a full network round trip before it sets the new version (it has to fetch
   * /assets/{id}/versions in between). For the whole of that window the app
   * held the NEW asset paired with the OLD asset's version — and every
   * consumer builds a request out of exactly that pair:
   *
   *   /assets/{new}/transcript?version_id={old}   -> 404 No version found
   *   /assets/{new}/stream?version_id={old}       -> 404
   *   /assets/{new}/comments?version_id={old}
   *   /assets/{new}/approvals?version_id={old}
   *
   * which is where the reported transcript 404 came from: an asset id and a
   * version id belonging to two different assets. Clearing here means the
   * key is simply null until the real version arrives, so the bogus request
   * is never made rather than being made and handled.
   *
   * Declared before the fetch effect so it runs first on an assetId change.
   * isLoading is true across that whole window, so consumers that
   * distinguish "still resolving" from "nothing to play" stay correct.
   */

  useEffect(() => {
    // Guarded so a fresh [] is not written on every mount: an unconditional
    // new array reference is its own re-render, which is the other half of
    // the loop above.
    setVersions((prev) => (prev.length ? [] : prev));
    setCurrentVersionRef.current(null);
  }, [assetId]);

  useEffect(() => {
    setIsLoading(true);
    setError(null);
    Promise.all([fetchAsset(), fetchComments()]).finally(() => {
      if (mountedRef.current) setIsLoading(false);
    });
  }, [fetchAsset, fetchComments]);

  const addComment = useCallback(
    async (payload: CreateCommentPayload): Promise<Comment> => {
      let comment: Comment;
      if (shareToken) {
        comment = await postShareComment(shareToken, assetId, payload, shareSession);
      } else {
        comment = await api.post<Comment>(
          `/assets/${assetId}/comments`,
          payload,
        );
      }
      if (mountedRef.current) {
        setComments((prev) => [...prev, comment]);
      }
      return comment;
    },
    // Same reason as fetchComments above: the session has to be the current
    // one, not the one that existed when this callback was first built.
    [assetId, shareToken, shareSessionParam],
  );

  const resolveComment = useCallback(
    async (commentId: string): Promise<void> => {
      await api.post(`/comments/${commentId}/resolve`);
      if (mountedRef.current) {
        setComments((prev) =>
          prev.map((c) => (c.id === commentId ? { ...c, resolved: true } : c)),
        );
      }
    },
    [],
  );

  const seekTo = useCallback(
    (time: number) => {
      setPlayheadTime(time);
    },
    [setPlayheadTime],
  );

  const pauseVideo = useCallback(() => {
    if (pauseHandlerRef.current) {
      pauseHandlerRef.current();
    }
  }, []);

  const registerPauseHandler = useCallback((handler: () => void) => {
    pauseHandlerRef.current = handler;
  }, []);

  const value = useMemo<ReviewContextValue>(
    () => ({
      assetId,
      asset,
      shareToken,
      shareSession,
      versions,
      comments,
      isLoading,
      error,
      addComment,
      resolveComment,
      seekTo,
      refetchComments,
      refetchVersions,
      pauseVideo,
      registerPauseHandler,
    }),
    [
      assetId,
      asset,
      versions,
      comments,
      isLoading,
      error,
      addComment,
      resolveComment,
      seekTo,
      refetchComments,
      refetchVersions,
      pauseVideo,
      registerPauseHandler,
    ],
  );

  return (
    <ReviewContext.Provider value={value}>{children}</ReviewContext.Provider>
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useReview(): ReviewContextValue {
  const ctx = useContext(ReviewContext);
  if (!ctx) {
    throw new Error("useReview must be used inside <ReviewProvider>");
  }
  return ctx;
}
