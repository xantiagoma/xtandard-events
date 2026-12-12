/**
 * Paths (ADR 0016): what people (or accounts) do after an event, before one, or from their first
 * event in the range — a Sankey of the top events per step with `$other`, drop-off and the time
 * between steps, plus the transitions as a table. State lives in the URL.
 *
 * @module
 */

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import {
  Dropdown,
  EmptyCard,
  formatCount,
  LoadingRow,
  Page,
  PageHeader,
  SectionCard,
  Segmented,
} from "@xtandard/kit/ui";
import { paths } from "../api.ts";
import { errorMessage, type PathLink } from "../types.ts";
import { SankeyChart } from "../charts/SankeyChart.tsx";
import { CohortPicker } from "../components/CohortPicker.tsx";
import { DateRangePicker, EventPicker, Field } from "../components/fields.tsx";
import { FilterEditor } from "../components/FilterEditor.tsx";
import { NoEventsYet } from "../components/Snippets.tsx";
import { eventLabel, formatSeconds } from "../lib/format.ts";
import { keys, useEventNames } from "../lib/queries.ts";
import { normalizePaths, PATH_WINDOW_OPTIONS, pathsBody, type PathsState } from "../lib/report.ts";
import { useProjectZone, useShell } from "../lib/shell.tsx";
import { useUrlState } from "../lib/url-state.ts";

const STEP_OPTIONS = [2, 3, 4, 5, 6];
const LIMIT_OPTIONS = [5, 8, 10, 15, 20];

export function PathsView(): React.ReactElement {
  const { project, capabilities } = useShell();
  const [state, setState] = useUrlState<PathsState>("q", normalizePaths);
  const names = useEventNames();
  const projectZone = useProjectZone();
  const body = pathsBody(state, undefined, projectZone);
  const result = useQuery({
    queryKey: keys.report("paths", project, body),
    queryFn: () => paths(project, body),
    enabled: !!project,
    placeholderData: keepPreviousData,
  });
  const set = (patch: Partial<PathsState>) => setState((s) => ({ ...s, ...patch }));
  const noEvents = names.isSuccess && names.data.length === 0;
  const anchored = state.anchor !== "$any";
  const unitWord = state.unit === "group" ? "accounts" : "people";
  const unitsWord = (n: number) =>
    state.unit === "group" ? (n === 1 ? "account" : "accounts") : n === 1 ? "person" : "people";

  return (
    <Page wide>
      <PageHeader
        title="Paths"
        description={`The events ${unitWord} do next — or did before — step by step.`}
      />
      {noEvents ? (
        <SectionCard title="Get started">
          <NoEventsYet />
        </SectionCard>
      ) : (
        <div className="flex flex-col gap-4">
          <SectionCard title="Path" bodyClassName="flex flex-col gap-4">
            <div className="flex flex-wrap items-end gap-4">
              {anchored && (
                <Field label="Paths">
                  <Segmented<"after" | "before">
                    value={state.direction}
                    onValueChange={(direction) => set({ direction })}
                    size="sm"
                    options={[
                      { value: "after", label: "After" },
                      { value: "before", label: "Before" },
                    ]}
                  />
                </Field>
              )}
              <Field label="Event">
                <EventPicker
                  label="Anchor event"
                  value={state.anchor}
                  events={names.data}
                  onChange={(anchor) => set({ anchor })}
                />
              </Field>
              <Field label="Steps">
                <Dropdown
                  value={String(state.steps)}
                  onValueChange={(v) => set({ steps: Number(v) })}
                  options={STEP_OPTIONS.map((n) => ({ value: String(n), label: String(n) }))}
                  aria-label="Steps"
                  className="min-w-[72px]"
                />
              </Field>
              <Field label="Within">
                <Dropdown
                  value={String(state.windowMs)}
                  onValueChange={(v) => set({ windowMs: Number(v) })}
                  options={PATH_WINDOW_OPTIONS.map((w) => ({
                    value: String(w.value),
                    label: w.label,
                  }))}
                  aria-label="Path window"
                  className="min-w-[120px]"
                />
              </Field>
              <Field label="Events per step">
                <Dropdown
                  value={String(state.limit)}
                  onValueChange={(v) => set({ limit: Number(v) })}
                  options={LIMIT_OPTIONS.map((n) => ({ value: String(n), label: String(n) }))}
                  aria-label="Events per step"
                  className="min-w-[72px]"
                />
              </Field>
            </div>
            <FilterEditor value={state.where} onChange={(where) => set({ where })} />
            <div className="flex flex-wrap items-end gap-4 border-t border-border pt-4">
              <Field label="Count">
                <Segmented<"person" | "group">
                  value={state.unit}
                  onValueChange={(unit) => set({ unit })}
                  size="sm"
                  options={[
                    { value: "person", label: "People" },
                    { value: "group", label: "Accounts" },
                  ]}
                />
              </Field>
              <Field label="Repeated events">
                <Segmented<"keep" | "collapse">
                  value={state.collapseRepeats ? "collapse" : "keep"}
                  onValueChange={(v) => set({ collapseRepeats: v === "collapse" })}
                  size="sm"
                  options={[
                    { value: "keep", label: "Keep" },
                    { value: "collapse", label: "Collapse" },
                  ]}
                />
              </Field>
              <Field label="Exclude">
                <div className="flex flex-wrap items-center gap-1">
                  {state.exclude.map((e) => (
                    <span
                      key={e}
                      className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[12px]"
                    >
                      {eventLabel(e)}
                      <button
                        type="button"
                        aria-label={`Stop excluding ${eventLabel(e)}`}
                        className="rounded outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => set({ exclude: state.exclude.filter((x) => x !== e) })}
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  ))}
                  {state.exclude.length < 20 && (
                    <EventPicker
                      label="Exclude event"
                      value=""
                      allowAny={false}
                      events={names.data?.filter(
                        (n) => n.event !== state.anchor && !state.exclude.includes(n.event),
                      )}
                      onChange={(e) => e && set({ exclude: [...state.exclude, e] })}
                      className="min-w-[150px]"
                    />
                  )}
                </div>
              </Field>
              <CohortPicker value={state.cohort} onChange={(cohort) => set({ cohort })} />
              <Field label={anchored ? "Anchor in" : "Date range"}>
                <DateRangePicker
                  value={state.range}
                  onChange={(range) => set({ range })}
                  maxDays={capabilities.maxRangeDays}
                  timeZone={projectZone}
                />
              </Field>
            </div>
          </SectionCard>

          <SectionCard title="Flow" aria-label="Paths chart">
            {result.isPending ? (
              <LoadingRow label="Following the paths…" />
            ) : result.isError ? (
              <p className="text-[13px] text-destructive" role="alert">
                {errorMessage(result.error)}
              </p>
            ) : result.data.units === 0 ? (
              <EmptyCard>
                {anchored
                  ? `Nobody did ${eventLabel(state.anchor)} in this range.`
                  : "No events in this range."}
              </EmptyCard>
            ) : (
              <>
                <p className="mb-3 text-[12.5px] text-muted-foreground">
                  {formatCount(result.data.units)} {unitsWord(result.data.units)}{" "}
                  {anchored
                    ? `${state.direction === "after" ? "after" : "before"} ${eventLabel(state.anchor)}`
                    : "from their first event"}
                </p>
                <SankeyChart
                  result={result.data}
                  label={`Paths ${state.direction} ${eventLabel(state.anchor)}`}
                  loading={result.isFetching}
                />
              </>
            )}
          </SectionCard>

          {result.data && result.data.links.length > 0 && (
            <SectionCard title="Transitions" flush>
              <LinksTable links={result.data.links} />
            </SectionCard>
          )}
        </div>
      )}
    </Page>
  );
}

function LinksTable({ links }: { links: PathLink[] }) {
  const name = (e: string) => (e === "$other" ? "Other events" : eventLabel(e));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]" aria-label="Path transitions">
        <thead>
          <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
            <th scope="col" className="px-4 py-2 font-medium">
              Step
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              From
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              To
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              Count
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              Avg. time
            </th>
          </tr>
        </thead>
        <tbody>
          {links.map((l, i) => (
            <tr key={i} className="border-b border-border last:border-0">
              <td className="px-4 py-2 tabular-nums text-muted-foreground">
                {l.step + 1} → {l.step + 2}
              </td>
              <td className="px-4 py-2">{name(l.from)}</td>
              <td className="px-4 py-2">{name(l.to)}</td>
              <td className="px-4 py-2 text-right font-semibold tabular-nums">
                {formatCount(l.count)}
              </td>
              <td className="px-4 py-2 text-right tabular-nums">{formatSeconds(l.avgSeconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
