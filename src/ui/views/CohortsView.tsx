/**
 * Cohorts (ADR 0016): the project's saved cohorts, a builder ("all of" / "any of" conditions: did
 * an event N times within D days, did not, person traits) with a live size, and a saved cohort's
 * members (with `persons:read`). Saving needs `cohorts:write`. Reports pick a cohort from their
 * "Cohort" field.
 *
 * @module
 */

import * as React from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import {
  Button,
  ConfirmDialog,
  Dropdown,
  EmptyCard,
  formatCount,
  LoadingRow,
  Mono,
  Page,
  PageHeader,
  SectionCard,
  Segmented,
  TextInput,
} from "@xtandard/kit/ui";
import {
  cohortMembers,
  createCohort,
  deleteCohort,
  previewCohort,
  updateCohort,
  type CohortMembersPage,
} from "../api.ts";
import type { Cohort } from "../types.ts";
import { errorMessage } from "../types.ts";
import { useCohortList } from "../components/CohortPicker.tsx";
import { EventPicker, Field } from "../components/fields.tsx";
import { FilterEditor } from "../components/FilterEditor.tsx";
import {
  builderToFilter,
  emptyBuilder,
  filterToBuilder,
  newCondition,
  WITHIN_OPTIONS,
  type CohortBuilder,
  type CohortCondition,
} from "../lib/cohorts.ts";
import { keys, useEventNames } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";
import { useUrlState } from "../lib/url-state.ts";

const NEW = "new";

export function CohortsView(): React.ReactElement {
  const { project, can } = useShell();
  const list = useCohortList();
  const [selected, setSelected] = useUrlState<string>("cohort", (raw) =>
    typeof raw === "string" && raw ? raw : "",
  );
  const cohort = list.data?.find((c) => c.id === selected) ?? null;
  const editing = selected === NEW || cohort !== null;
  const writable = can("cohorts:write");

  return (
    <Page wide>
      <PageHeader
        title="Cohorts"
        description="Saved groups of people, by what they did and who they are. Pick one in any report."
        actions={
          writable ? (
            <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setSelected(NEW)}>
              New cohort
            </Button>
          ) : undefined
        }
      />
      <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        <SectionCard title="Saved" flush>
          {list.isPending ? (
            <LoadingRow label="Loading cohorts…" />
          ) : list.isError ? (
            <p className="p-4 text-[13px] text-destructive" role="alert">
              {errorMessage(list.error)}
            </p>
          ) : list.data.length === 0 ? (
            <EmptyCard>No saved cohorts yet.</EmptyCard>
          ) : (
            <ul aria-label="Saved cohorts">
              {list.data.map((c) => (
                <li key={c.id} className="border-b border-border last:border-0">
                  <button
                    type="button"
                    aria-current={c.id === selected ? "true" : undefined}
                    onClick={() => setSelected(c.id)}
                    className="flex w-full flex-col items-start gap-0.5 px-4 py-2.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-muted"
                  >
                    <span className="text-[13px] font-medium">{c.name}</span>
                    {c.description && (
                      <span className="line-clamp-1 text-[12px] text-muted-foreground">
                        {c.description}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
        <div className="flex min-w-0 flex-col gap-4">
          {editing ? (
            <CohortEditor
              key={selected}
              project={project}
              cohort={cohort}
              writable={writable}
              onSaved={(c) => setSelected(c.id)}
              onDeleted={() => setSelected("")}
            />
          ) : (
            <SectionCard title="Definition">
              <EmptyCard>
                {writable
                  ? "Pick a saved cohort, or create a new one."
                  : "Pick a saved cohort to see who is in it."}
              </EmptyCard>
            </SectionCard>
          )}
          {cohort && can("persons:read") && <MembersCard project={project} cohort={cohort} />}
        </div>
      </div>
    </Page>
  );
}

function CohortEditor({
  project,
  cohort,
  writable,
  onSaved,
  onDeleted,
}: {
  project: string;
  cohort: Cohort | null;
  writable: boolean;
  onSaved: (c: Cohort) => void;
  onDeleted: () => void;
}) {
  const queryClient = useQueryClient();
  const names = useEventNames();
  const initial = cohort ? filterToBuilder(cohort.filter) : emptyBuilder();
  const [name, setName] = React.useState(cohort?.name ?? "");
  const [description, setDescription] = React.useState(cohort?.description ?? "");
  const [builder, setBuilder] = React.useState<CohortBuilder | null>(initial);
  const [confirming, setConfirming] = React.useState(false);
  const filter = builder ? builderToFilter(builder) : (cohort?.filter ?? null);

  // The size, recomputed as the definition changes (a short debounce keeps typing cheap).
  const filterKey = JSON.stringify(filter);
  const [debouncedKey, setDebouncedKey] = React.useState(filterKey);
  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedKey(filterKey), 300);
    return () => clearTimeout(t);
  }, [filterKey]);
  const debounced = React.useMemo(() => JSON.parse(debouncedKey) as typeof filter, [debouncedKey]);
  const preview = useQuery({
    queryKey: ["cohort-preview", project, debounced],
    queryFn: () => previewCohort(project, debounced!, 1),
    enabled: !!project && debounced !== null,
    placeholderData: keepPreviousData,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: keys.cohorts(project) });
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        filter: filter!,
      };
      return cohort ? updateCohort(project, cohort.id, body) : createCohort(project, body);
    },
    onSuccess: async (c) => {
      await invalidate();
      onSaved(c);
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteCohort(project, cohort!.id),
    onSuccess: async () => {
      setConfirming(false);
      await invalidate();
      onDeleted();
    },
  });

  const setCondition = (i: number, patch: Partial<CohortCondition>) =>
    setBuilder((b) =>
      b ? { ...b, conditions: b.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) } : b,
    );

  return (
    <SectionCard title={cohort ? cohort.name : "New cohort"} bodyClassName="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-4">
        <Field label="Name" htmlFor="cohort-name">
          <TextInput
            id="cohort-name"
            value={name}
            disabled={!writable}
            onChange={(e) => setName(e.target.value)}
            placeholder="Power users"
            className="w-[240px]"
          />
        </Field>
        <Field label="Description" htmlFor="cohort-description" className="flex-1">
          <TextInput
            id="cohort-description"
            value={description}
            disabled={!writable}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Optional"
          />
        </Field>
      </div>

      {builder === null ? (
        <div className="flex flex-col gap-2 text-[13px]">
          <p className="text-muted-foreground">
            This cohort nests conditions the builder can't show; edit it through the API.
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 text-[12px]">
            {JSON.stringify(cohort?.filter, null, 2)}
          </pre>
        </div>
      ) : (
        <fieldset className="flex flex-col gap-3" disabled={!writable}>
          <legend className="sr-only">Conditions</legend>
          {builder.conditions.length > 1 && (
            <Segmented<"and" | "or">
              value={builder.match}
              onValueChange={(match) => setBuilder({ ...builder, match })}
              size="sm"
              options={[
                { value: "and", label: "All of" },
                { value: "or", label: "Any of" },
              ]}
            />
          )}
          <ol className="flex flex-col gap-3" aria-label="Cohort conditions">
            {builder.conditions.map((c, i) => (
              <li
                key={i}
                className="flex flex-col gap-2 rounded-md border border-border p-3"
                data-testid="cohort-condition"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Dropdown
                    value={c.kind}
                    onValueChange={(kind) =>
                      setCondition(i, { kind: kind as CohortCondition["kind"], where: [] })
                    }
                    options={[
                      { value: "did", label: "Did" },
                      { value: "didNot", label: "Did not do" },
                      { value: "traits", label: "Has traits" },
                    ]}
                    aria-label={`Condition ${i + 1} kind`}
                    className="min-w-[120px]"
                  />
                  {c.kind !== "traits" && (
                    <>
                      <EventPicker
                        label={`Condition ${i + 1} event`}
                        value={c.event}
                        events={names.data}
                        onChange={(event) => setCondition(i, { event })}
                      />
                      {c.kind === "did" && (
                        <label className="flex items-center gap-1.5 text-[13px]">
                          at least
                          <TextInput
                            type="number"
                            min={1}
                            max={10000}
                            value={String(c.atLeast)}
                            aria-label={`Condition ${i + 1} minimum count`}
                            onChange={(e) =>
                              setCondition(i, {
                                atLeast: Math.min(
                                  10000,
                                  Math.max(1, Math.trunc(Number(e.target.value)) || 1),
                                ),
                              })
                            }
                            className="w-[72px]"
                          />
                          {c.atLeast === 1 ? "time" : "times"}
                        </label>
                      )}
                      <Dropdown
                        value={String(c.within)}
                        onValueChange={(v) => setCondition(i, { within: Number(v) })}
                        options={WITHIN_OPTIONS.map((w) => ({
                          value: String(w.value),
                          label: w.label,
                        }))}
                        aria-label={`Condition ${i + 1} time window`}
                        className="min-w-[150px]"
                      />
                    </>
                  )}
                  {builder.conditions.length > 1 && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove condition ${i + 1}`}
                      icon={<X className="size-4" />}
                      onClick={() =>
                        setBuilder({
                          ...builder,
                          conditions: builder.conditions.filter((_, j) => j !== i),
                        })
                      }
                    />
                  )}
                </div>
                <FilterEditor
                  label={c.kind === "traits" ? "Traits" : `Condition ${i + 1} filters`}
                  value={c.where}
                  onChange={(where) => setCondition(i, { where })}
                  {...(c.kind === "traits" ? {} : { event: c.event })}
                />
                {c.kind === "traits" && (
                  <p className="text-[12px] text-muted-foreground">
                    Fields are person traits: <Mono>traits.plan</Mono>, <Mono>traits.email</Mono>…
                  </p>
                )}
              </li>
            ))}
          </ol>
          {builder.conditions.length < 10 && (
            <div>
              <Button
                variant="ghost"
                size="sm"
                icon={<Plus className="size-4" />}
                onClick={() =>
                  setBuilder({ ...builder, conditions: [...builder.conditions, newCondition()] })
                }
              >
                Add condition
              </Button>
            </div>
          )}
        </fieldset>
      )}

      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        <p className="text-[13px]" aria-live="polite" data-testid="cohort-size">
          {filter === null ? (
            <span className="text-muted-foreground">Complete the conditions to see the size.</span>
          ) : preview.isError ? (
            <span className="text-destructive">{errorMessage(preview.error)}</span>
          ) : preview.data ? (
            <>
              <span className="font-semibold tabular-nums">{formatCount(preview.data.size)}</span>{" "}
              {preview.data.size === 1 ? "person" : "people"} today
            </>
          ) : (
            <span className="text-muted-foreground">Counting…</span>
          )}
        </p>
        {writable && (
          <div className="ml-auto flex items-center gap-2">
            {cohort && (
              <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
                Delete
              </Button>
            )}
            <Button
              size="sm"
              disabled={!name.trim() || filter === null}
              loading={save.isPending}
              onClick={() => save.mutate()}
            >
              {cohort ? "Save changes" : "Save cohort"}
            </Button>
          </div>
        )}
      </div>
      {save.isError && (
        <p className="text-[13px] text-destructive" role="alert">
          {errorMessage(save.error)}
        </p>
      )}
      {cohort && (
        <ConfirmDialog
          open={confirming}
          onClose={() => setConfirming(false)}
          onConfirm={() => remove.mutate()}
          title={`Delete ${cohort.name}?`}
          confirmLabel="Delete cohort"
          danger
          loading={remove.isPending}
        >
          <p className="text-[13px]">
            Reports and links that name this cohort stop working. The people in it are not affected.
          </p>
        </ConfirmDialog>
      )}
    </SectionCard>
  );
}

function MembersCard({ project, cohort }: { project: string; cohort: Cohort }) {
  const { go } = useShell();
  const [cursors, setCursors] = React.useState<string[]>([""]);
  const cursor = cursors.at(-1)!;
  const page = useQuery<CohortMembersPage>({
    queryKey: keys.cohortMembers(project, cohort.id, cursor),
    queryFn: () => cohortMembers(project, cohort.id, { limit: 50, ...(cursor ? { cursor } : {}) }),
    placeholderData: keepPreviousData,
  });
  return (
    <SectionCard title={page.data ? `Members · ${formatCount(page.data.size)}` : "Members"} flush>
      {page.isPending ? (
        <LoadingRow label="Finding members…" />
      ) : page.isError ? (
        <p className="p-4 text-[13px] text-destructive" role="alert">
          {errorMessage(page.error)}
        </p>
      ) : page.data.items.length === 0 ? (
        <EmptyCard>Nobody matches today.</EmptyCard>
      ) : (
        <>
          <ul aria-label="Cohort members" className="grid sm:grid-cols-2">
            {page.data.items.map((id) => (
              <li key={id} className="border-b border-border">
                <button
                  type="button"
                  onClick={() => go(`/people/${encodeURIComponent(id)}`)}
                  className="w-full truncate px-4 py-2 text-left font-mono text-[12.5px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {id}
                </button>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-end gap-2 px-4 py-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={cursors.length === 1}
              onClick={() => setCursors(cursors.slice(0, -1))}
            >
              Previous
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={!page.data.next}
              onClick={() => page.data.next && setCursors([...cursors, page.data.next])}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </SectionCard>
  );
}
