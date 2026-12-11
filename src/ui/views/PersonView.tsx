/**
 * A person: traits, every distinct id merged into them, their accounts, and their timeline (every
 * mapped id, newest first, infinite scroll). Data rights: download the GDPR export (`persons:export`)
 * and erase the person (`persons:write`, behind a confirmation dialog).
 *
 * @module
 */

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Download, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyCard,
  formatDateTime,
  LoadingRow,
  Mono,
  Page,
  PageHeader,
  SectionCard,
  StatCard,
  TextInput,
  relativeTime,
  useToast,
} from "@xtandard/kit/ui";
import { deletePerson, downloadBlob, exportPerson, getPerson, personEvents } from "../api.ts";
import { errorMessage, EventsApiError } from "../types.ts";
import { KeyValueTable } from "../components/JsonView.tsx";
import { Timeline } from "../components/Timeline.tsx";
import { personName } from "../lib/format.ts";
import { keys, useWrite } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";
import { accountPath } from "../lib/paths.ts";

export function PersonView({ id }: { id: string }): React.ReactElement {
  const { project, can, go } = useShell();
  const toast = useToast();
  const qc = useQueryClient();
  const person = useQuery({
    queryKey: keys.person(project, id),
    queryFn: () => getPerson(project, id),
    retry: false,
  });
  const [confirming, setConfirming] = React.useState(false);
  const [typed, setTyped] = React.useState("");
  const [exporting, setExporting] = React.useState(false);

  const remove = useWrite(() => deletePerson(project, id), {
    success: (_v, r) => `Deleted the person, ${r.events} events and ${r.identities} identities`,
    error: "Could not delete the person",
    invalidate: [keys.persons(project), ["report"], keys.events(project)],
    onSuccess: () => {
      setConfirming(false);
      qc.removeQueries({ queryKey: keys.person(project, id) });
      go("/people");
    },
  });

  const onExport = async () => {
    setExporting(true);
    try {
      downloadBlob(await exportPerson(project, id), `person-${id}.json`);
    } catch (error) {
      toast.add("error", "Could not export the person", errorMessage(error));
    } finally {
      setExporting(false);
    }
  };

  if (person.isPending)
    return (
      <Page>
        <LoadingRow label="Loading person…" />
      </Page>
    );
  if (person.isError) {
    const missing = person.error instanceof EventsApiError && person.error.status === 404;
    return (
      <Page>
        <EmptyCard
          className="mt-6"
          action={
            <Button variant="secondary" onClick={() => go("/people")}>
              Back to people
            </Button>
          }
        >
          {missing ? "This person does not exist (or was deleted)." : errorMessage(person.error)}
        </EmptyCard>
      </Page>
    );
  }
  const p = person.data;
  const name = personName(p);

  return (
    <Page wide>
      <button
        type="button"
        onClick={() => go("/people")}
        className="mb-2 flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden /> People
      </button>
      <PageHeader
        title={name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Mono className="text-[12px]">{p.id}</Mono>
            <Badge>{p.identified ? "identified" : "anonymous"}</Badge>
          </span>
        }
        actions={
          <div className="flex gap-2">
            {can("persons:export") && (
              <Button
                variant="secondary"
                icon={<Download className="size-4" />}
                loading={exporting}
                onClick={() => void onExport()}
              >
                Export data
              </Button>
            )}
            {can("persons:write") && (
              <Button
                variant="danger"
                icon={<Trash2 className="size-4" />}
                onClick={() => {
                  setTyped("");
                  setConfirming(true);
                }}
              >
                Delete
              </Button>
            )}
          </div>
        }
      />
      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <StatCard
          label="First seen"
          value={relativeTime(p.firstSeen)}
          hint={formatDateTime(p.firstSeen)}
        />
        <StatCard
          label="Last seen"
          value={relativeTime(p.lastSeen)}
          hint={formatDateTime(p.lastSeen)}
        />
        <StatCard
          label="Identities"
          value={p.distinctIds.length}
          hint={`${p.groups.length} account${p.groups.length === 1 ? "" : "s"}`}
        />
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="flex flex-col gap-4">
          <SectionCard title="Traits">
            <KeyValueTable
              data={p.traits}
              label="Traits"
              empty="No traits: call identify with traits."
            />
          </SectionCard>
          <SectionCard title="Distinct ids">
            <ul className="flex flex-col gap-1" aria-label="Distinct ids">
              {p.distinctIds.map((d) => (
                <li key={d}>
                  <Mono className="text-[12.5px]">{d}</Mono>
                </li>
              ))}
            </ul>
          </SectionCard>
          <SectionCard title="Accounts">
            {p.groups.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">Not in any account.</p>
            ) : (
              <ul className="flex flex-wrap gap-2" aria-label="Accounts">
                {p.groups.map((g) => (
                  <li key={g}>
                    <button
                      type="button"
                      onClick={() => go(accountPath(g))}
                      className="rounded-md border border-border px-2 py-1 font-mono text-[12px] hover:bg-muted"
                    >
                      {g}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
        <SectionCard title="Timeline" flush>
          <Timeline
            queryKey={[...keys.person(project, id), "events"]}
            fetchPage={(cursor) => personEvents(project, id, { cursor })}
            label="Timeline"
            showPerson={p.distinctIds.length > 1}
          />
        </SectionCard>
      </div>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => remove.mutate(undefined)}
        title={`Delete ${name}?`}
        confirmLabel="Delete person"
        danger
        loading={remove.isPending}
        confirmDisabled={typed.trim() !== p.id}
      >
        <div className="flex flex-col gap-3 text-[13px]">
          <p>
            This erases the person, all {p.distinctIds.length} of their identities and every event
            they sent. Reports are recomputed without them. It cannot be undone.
          </p>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">
              Type <Mono className="text-foreground">{p.id}</Mono> to confirm
            </span>
            <TextInput
              aria-label="Person id to confirm"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
            />
          </label>
        </div>
      </ConfirmDialog>
    </Page>
  );
}
