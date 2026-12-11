/**
 * People: search persons (distinct id, email or name), newest activity first, with infinite paging.
 * A row opens the person's page. `?search=` is kept in the URL (the event lists link here).
 *
 * @module
 */

import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useSearchParams } from "wouter";
import {
  Avatar,
  Badge,
  Button,
  EmptyCard,
  initials,
  LoadingRow,
  Mono,
  Page,
  PageHeader,
  relativeTime,
  SectionCard,
  TextInput,
} from "@xtandard/kit/ui";
import { listPersons } from "../api.ts";
import { errorMessage } from "../types.ts";
import { personName } from "../lib/format.ts";
import { keys } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";
import { personPath } from "../lib/paths.ts";

/** A debounced copy of `value`. */
export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function PeopleView(): React.ReactElement {
  const { project, go } = useShell();
  const [params] = useSearchParams();
  const [search, setSearch] = React.useState(params.get("search") ?? "");
  const q = useDebounced(search.trim());
  const persons = useInfiniteQuery({
    queryKey: [...keys.persons(project), q],
    queryFn: ({ pageParam }) => listPersons(project, { search: q || undefined, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const rows = persons.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Page wide>
      <PageHeader
        title="People"
        description="Everyone who sent an event, with their identities merged."
      />
      <SectionCard
        title="People"
        flush
        actions={
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <TextInput
              aria-label="Search people"
              placeholder="Search id, email or name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-[260px] pl-8"
            />
          </div>
        }
      >
        {persons.isPending ? (
          <LoadingRow label="Loading people…" />
        ) : persons.isError ? (
          <p className="p-4 text-[13px] text-destructive">{errorMessage(persons.error)}</p>
        ) : rows.length === 0 ? (
          <EmptyCard className="m-4">
            {q ? `Nobody matches “${q}”.` : "No people yet: identify users to see them here."}
          </EmptyCard>
        ) : (
          <>
            <table className="w-full text-[13px]" aria-label="People">
              <thead>
                <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
                  <th scope="col" className="px-4 py-2 font-medium">
                    Person
                  </th>
                  <th scope="col" className="hidden px-4 py-2 font-medium md:table-cell">
                    Distinct ids
                  </th>
                  <th scope="col" className="hidden px-4 py-2 font-medium lg:table-cell">
                    Accounts
                  </th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">
                    Last seen
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => {
                  const name = personName(p);
                  return (
                    <tr
                      key={p.id}
                      className="border-b border-border last:border-0 hover:bg-muted/40"
                    >
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => go(personPath(p.id))}
                          className="flex items-center gap-2.5 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <Avatar initials={initials(name)} />
                          <span className="min-w-0">
                            <span className="block truncate font-medium hover:underline">
                              {name}
                            </span>
                            {typeof p.traits.email === "string" && p.traits.email !== name && (
                              <span className="block truncate text-[12px] text-muted-foreground">
                                {p.traits.email}
                              </span>
                            )}
                          </span>
                          {!p.identified && <Badge>anonymous</Badge>}
                        </button>
                      </td>
                      <td className="hidden max-w-[280px] px-4 py-2 md:table-cell">
                        <Mono className="block truncate text-[12px] text-muted-foreground">
                          {p.distinctIds.join(", ")}
                        </Mono>
                      </td>
                      <td className="hidden px-4 py-2 lg:table-cell">
                        <span className="text-[12px] text-muted-foreground">
                          {p.groups?.join(", ") || "—"}
                        </span>
                      </td>
                      <td className="px-4 py-2 text-right text-muted-foreground tabular-nums">
                        {relativeTime(p.lastSeen)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {persons.hasNextPage && (
              <div className="flex justify-center border-t border-border p-3">
                <Button
                  variant="ghost"
                  size="sm"
                  loading={persons.isFetchingNextPage}
                  onClick={() => void persons.fetchNextPage()}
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
