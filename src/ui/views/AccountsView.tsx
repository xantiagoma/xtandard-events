/**
 * Accounts (Segment groups): search by id or name, newest activity first. A row opens the account.
 *
 * @module
 */

import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import {
  Button,
  EmptyCard,
  formatCount,
  LoadingRow,
  Mono,
  Page,
  PageHeader,
  relativeTime,
  SectionCard,
  TextInput,
} from "@xtandard/kit/ui";
import { listGroups } from "../api.ts";
import { errorMessage } from "../types.ts";
import { groupName } from "../lib/format.ts";
import { accountPath } from "../lib/paths.ts";
import { keys } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";
import { useDebounced } from "./PeopleView.tsx";

export function AccountsView(): React.ReactElement {
  const { project, go } = useShell();
  const [search, setSearch] = React.useState("");
  const q = useDebounced(search.trim());
  const groups = useInfiniteQuery({
    queryKey: [...keys.groups(project), q],
    queryFn: ({ pageParam }) => listGroups(project, { search: q || undefined, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const rows = groups.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Page wide>
      <PageHeader
        title="Accounts"
        description="Companies and teams your users belong to (Segment group calls)."
      />
      <SectionCard
        title="Accounts"
        flush
        actions={
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <TextInput
              aria-label="Search accounts"
              placeholder="Search id or name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-[240px] pl-8"
            />
          </div>
        }
      >
        {groups.isPending ? (
          <LoadingRow label="Loading accounts…" />
        ) : groups.isError ? (
          <p className="p-4 text-[13px] text-destructive">{errorMessage(groups.error)}</p>
        ) : rows.length === 0 ? (
          <EmptyCard className="m-4">
            {q ? (
              `No account matches “${q}”.`
            ) : (
              <>
                No accounts yet. Call{" "}
                <code className="font-mono">analytics.group("acme", {'{ name: "Acme" }'})</code> to
                attribute users to an account.
              </>
            )}
          </EmptyCard>
        ) : (
          <>
            <table className="w-full text-[13px]" aria-label="Accounts">
              <thead>
                <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
                  <th scope="col" className="px-4 py-2 font-medium">
                    Account
                  </th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">
                    Members
                  </th>
                  <th scope="col" className="hidden px-4 py-2 text-right font-medium md:table-cell">
                    First seen
                  </th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">
                    Last seen
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((g) => (
                  <tr key={g.id} className="border-b border-border last:border-0 hover:bg-muted/40">
                    <td className="px-4 py-2">
                      <button
                        type="button"
                        onClick={() => go(accountPath(g.id))}
                        className="flex flex-col rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="font-medium hover:underline">{groupName(g)}</span>
                        <Mono className="text-[12px] text-muted-foreground">{g.id}</Mono>
                      </button>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">
                      {formatCount(g.memberCount)}
                    </td>
                    <td className="hidden px-4 py-2 text-right text-muted-foreground md:table-cell">
                      {relativeTime(g.firstSeen)}
                    </td>
                    <td className="px-4 py-2 text-right text-muted-foreground">
                      {relativeTime(g.lastSeen)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {groups.hasNextPage && (
              <div className="flex justify-center border-t border-border p-3">
                <Button
                  variant="ghost"
                  size="sm"
                  loading={groups.isFetchingNextPage}
                  onClick={() => void groups.fetchNextPage()}
                >
                  Load more
                </Button>
              </div>
            )}
          </>
        )}
      </SectionCard>
    </Page>
  );
}
