/**
 * A paged event timeline (a person's, an account's): TanStack infinite query over a keyset cursor,
 * rendered by {@link EventList}.
 *
 * @module
 */

import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { EmptyCard, LoadingRow } from "@xtandard/kit/ui";
import type { Page, StoredEvent } from "../types.ts";
import { errorMessage } from "../types.ts";
import { EventList } from "./EventList.tsx";

/** An infinite timeline for `queryKey`, fetching pages with `fetchPage(cursor)`. */
export function Timeline({
  queryKey,
  fetchPage,
  label,
  onPerson,
  showPerson,
  empty = "No events yet.",
}: {
  queryKey: readonly unknown[];
  fetchPage: (cursor: string | undefined) => Promise<Page<StoredEvent>>;
  label: string;
  onPerson?: (distinctId: string) => void;
  showPerson?: boolean;
  empty?: string;
}): React.ReactElement {
  const q = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  if (q.isPending) return <LoadingRow label="Loading events…" />;
  if (q.isError) return <p className="p-4 text-[13px] text-destructive">{errorMessage(q.error)}</p>;
  const events = q.data.pages.flatMap((p) => p.items);
  if (events.length === 0) return <EmptyCard className="m-3">{empty}</EmptyCard>;
  return (
    <EventList
      events={events}
      label={label}
      onPerson={onPerson}
      showPerson={showPerson}
      hasMore={q.hasNextPage}
      loadingMore={q.isFetchingNextPage}
      onLoadMore={() => {
        if (!q.isFetchingNextPage) void q.fetchNextPage();
      }}
    />
  );
}
