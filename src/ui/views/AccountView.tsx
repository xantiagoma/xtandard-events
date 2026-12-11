/**
 * An account: traits, members (persons in the account, most recently active first) and the
 * account's timeline (events whose `groupId` is the account).
 *
 * @module
 */

import * as React from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import {
  Avatar,
  Button,
  EmptyCard,
  formatCount,
  formatDateTime,
  initials,
  LoadingRow,
  Mono,
  Page,
  PageHeader,
  relativeTime,
  SectionCard,
  StatCard,
} from "@xtandard/kit/ui";
import { getGroup, groupEvents, listPersons } from "../api.ts";
import { errorMessage, EventsApiError } from "../types.ts";
import { KeyValueTable } from "../components/JsonView.tsx";
import { Timeline } from "../components/Timeline.tsx";
import { groupName, personName } from "../lib/format.ts";
import { personPath } from "../lib/paths.ts";
import { keys } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";

export function AccountView({ id }: { id: string }): React.ReactElement {
  const { project, go } = useShell();
  const group = useQuery({
    queryKey: keys.group(project, id),
    queryFn: () => getGroup(project, id),
    retry: false,
  });
  const members = useInfiniteQuery({
    queryKey: [...keys.group(project, id), "members"],
    queryFn: ({ pageParam }) => listPersons(project, { groupId: id, cursor: pageParam, limit: 20 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });

  if (group.isPending)
    return (
      <Page>
        <LoadingRow label="Loading account…" />
      </Page>
    );
  if (group.isError) {
    const missing = group.error instanceof EventsApiError && group.error.status === 404;
    return (
      <Page>
        <EmptyCard
          className="mt-6"
          action={
            <Button variant="secondary" onClick={() => go("/accounts")}>
              Back to accounts
            </Button>
          }
        >
          {missing ? "This account does not exist." : errorMessage(group.error)}
        </EmptyCard>
      </Page>
    );
  }
  const g = group.data;
  const people = members.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Page wide>
      <button
        type="button"
        onClick={() => go("/accounts")}
        className="mb-2 flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden /> Accounts
      </button>
      <PageHeader title={groupName(g)} description={<Mono className="text-[12px]">{g.id}</Mono>} />
      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <StatCard label="Members" value={formatCount(g.memberCount)} />
        <StatCard
          label="First seen"
          value={relativeTime(g.firstSeen)}
          hint={formatDateTime(g.firstSeen)}
        />
        <StatCard
          label="Last seen"
          value={relativeTime(g.lastSeen)}
          hint={formatDateTime(g.lastSeen)}
        />
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="flex flex-col gap-4">
          <SectionCard title="Traits">
            <KeyValueTable
              data={g.traits}
              label="Account traits"
              empty="No traits: pass traits to group()."
            />
          </SectionCard>
          <SectionCard title="Members" flush>
            {members.isPending ? (
              <LoadingRow label="Loading members…" />
            ) : people.length === 0 ? (
              <p className="p-4 text-[13px] text-muted-foreground">No members.</p>
            ) : (
              <ul aria-label="Members">
                {people.map((p) => {
                  const name = personName(p);
                  return (
                    <li key={p.id} className="border-b border-border last:border-0">
                      <button
                        type="button"
                        onClick={() => go(personPath(p.id))}
                        className="flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-muted/40"
                      >
                        <Avatar initials={initials(name)} />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                          {name}
                        </span>
                        <span className="text-[12px] text-muted-foreground">
                          {relativeTime(p.lastSeen)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {members.hasNextPage && (
              <div className="flex justify-center border-t border-border p-2">
                <Button
                  variant="ghost"
                  size="sm"
                  loading={members.isFetchingNextPage}
                  onClick={() => void members.fetchNextPage()}
                >
                  More members
                </Button>
              </div>
            )}
          </SectionCard>
        </div>
        <SectionCard title="Timeline" flush>
          <Timeline
            queryKey={[...keys.group(project, id), "events"]}
            fetchPage={(cursor) => groupEvents(project, id, { cursor })}
            label="Account timeline"
            onPerson={(d) => go("/people", { search: d })}
          />
        </SectionCard>
      </div>
    </Page>
  );
}
