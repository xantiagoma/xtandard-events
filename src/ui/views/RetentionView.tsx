/**
 * Retention: cohorts of people by when they were first seen (or first did a start event), and the
 * share that came back (any event, or a return event) in each following period. The builder state
 * is kept in the URL; the result is the cohort heatmap.
 *
 * @module
 */

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  Dropdown,
  EmptyCard,
  LoadingRow,
  Page,
  PageHeader,
  SectionCard,
  Segmented,
} from "@xtandard/kit/ui";
import { retention } from "../api.ts";
import type { Interval } from "../types.ts";
import { errorMessage } from "../types.ts";
import { RetentionHeatmap } from "../charts/RetentionHeatmap.tsx";
import { DateRangePicker, EventPicker, Field, TimeZonePicker } from "../components/fields.tsx";
import { CohortPicker } from "../components/CohortPicker.tsx";
import { FilterEditor } from "../components/FilterEditor.tsx";
import { NoEventsYet } from "../components/Snippets.tsx";
import { eventLabel } from "../lib/format.ts";
import { keys, useEventNames } from "../lib/queries.ts";
import { normalizeRetention, retentionBody, type RetentionState } from "../lib/report.ts";
import { useProjectZone, useShell } from "../lib/shell.tsx";
import { useUrlState } from "../lib/url-state.ts";

const PERIOD_OPTIONS = [4, 6, 8, 12, 16, 26];

export function RetentionView(): React.ReactElement {
  const { project, capabilities } = useShell();
  const [state, setState] = useUrlState<RetentionState>("q", normalizeRetention);
  const names = useEventNames();
  const projectZone = useProjectZone();
  const timeZone = state.timeZone || projectZone;
  const body = retentionBody(state, undefined, projectZone);
  const result = useQuery({
    queryKey: keys.report("retention", project, body),
    queryFn: () => retention(project, body),
    enabled: !!project,
    placeholderData: keepPreviousData,
  });
  const set = (patch: Partial<RetentionState>) => setState((s) => ({ ...s, ...patch }));
  const noEvents = names.isSuccess && names.data.length === 0;
  const startOptions = [{ value: "", label: "First seen", description: "any first event" }];

  return (
    <Page wide>
      <PageHeader
        title="Retention"
        description="Of the people who started in a period, how many came back afterwards."
      />
      {noEvents ? (
        <SectionCard title="Get started">
          <NoEventsYet />
        </SectionCard>
      ) : (
        <div className="flex flex-col gap-4">
          <SectionCard title="Cohorts" bodyClassName="flex flex-col gap-4">
            <div className="flex flex-wrap items-end gap-4">
              <Field label="Cohort: people who">
                {state.startEvent ? (
                  <div className="flex items-center gap-2">
                    <EventPicker
                      label="Start event"
                      value={state.startEvent}
                      allowAny={false}
                      events={names.data}
                      onChange={(startEvent) => set({ startEvent })}
                    />
                    <button
                      type="button"
                      className="text-[12.5px] text-muted-foreground underline-offset-2 hover:underline"
                      onClick={() => set({ startEvent: "" })}
                    >
                      use first seen
                    </button>
                  </div>
                ) : (
                  <Dropdown
                    value=""
                    onValueChange={(v) => set({ startEvent: v })}
                    options={[
                      ...startOptions,
                      ...(names.data ?? [])
                        .filter((e) => e.type === "track")
                        .map((e) => ({
                          value: e.event,
                          label: `First did ${eventLabel(e.event)}`,
                        })),
                    ]}
                    aria-label="Start event"
                    className="min-w-[180px]"
                  />
                )}
              </Field>
              <Field label="Came back and did">
                <EventPicker
                  label="Return event"
                  value={state.returnEvent}
                  events={names.data}
                  onChange={(returnEvent) => set({ returnEvent })}
                />
              </Field>
              <Field label="Interval">
                <Segmented<Interval>
                  value={state.interval}
                  onValueChange={(interval) => set({ interval })}
                  size="sm"
                  options={[
                    { value: "day", label: "Day" },
                    { value: "week", label: "Week" },
                  ]}
                />
              </Field>
              <Field label="Periods">
                <Dropdown
                  value={String(state.periods)}
                  onValueChange={(v) => set({ periods: Number(v) })}
                  options={[...new Set([...PERIOD_OPTIONS, state.periods])]
                    .sort((a, b) => a - b)
                    .map((n) => ({ value: String(n), label: String(n) }))}
                  aria-label="Periods"
                  className="min-w-[80px]"
                />
              </Field>
              <CohortPicker
                label="Saved cohort"
                value={state.cohort}
                onChange={(cohort) => set({ cohort })}
              />
              <Field label="Cohorts from">
                <DateRangePicker
                  value={state.range}
                  onChange={(range) => set({ range })}
                  maxDays={capabilities.maxRangeDays}
                  timeZone={timeZone}
                />
              </Field>
              {capabilities.timeZones && (
                <Field label="Time zone">
                  <TimeZonePicker
                    value={state.timeZone}
                    projectZone={projectZone}
                    onChange={(tz) => set({ timeZone: tz })}
                  />
                </Field>
              )}
            </div>
            <FilterEditor
              value={state.where}
              onChange={(where) => set({ where })}
              event={state.returnEvent}
            />
          </SectionCard>

          <SectionCard title="Retention" aria-label="Retention cohorts" flush>
            {result.isPending ? (
              <LoadingRow label="Building cohorts…" />
            ) : result.isError ? (
              <p className="p-4 text-[13px] text-destructive" role="alert">
                {errorMessage(result.error)}
              </p>
            ) : result.data.cohorts.every((c) => c.size === 0) ? (
              <EmptyCard className="m-4">No one started in this range.</EmptyCard>
            ) : (
              <div className="p-3">
                <RetentionHeatmap
                  result={result.data}
                  label="Retention by cohort"
                  loading={result.isFetching}
                />
              </div>
            )}
          </SectionCard>
        </div>
      )}
    </Page>
  );
}
