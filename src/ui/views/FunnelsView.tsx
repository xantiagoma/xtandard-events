/**
 * Funnels: 2–`maxFunnelSteps` steps (in order, or in any order with `capabilities.unorderedFunnels`),
 * a conversion window, people or accounts, a breakdown, filters, a saved cohort and the first-step
 * date range (kept in the URL). The result draws as step columns with
 * conversion and time to convert; a breakdown adds one bar per value and a per-value table.
 *
 * @module
 */

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import {
  Button,
  Dropdown,
  EmptyCard,
  formatCount,
  LoadingRow,
  Page,
  PageHeader,
  SectionCard,
  Segmented,
} from "@xtandard/kit/ui";
import { funnel } from "../api.ts";
import type { FunnelLine } from "../types.ts";
import { errorMessage } from "../types.ts";
import { FunnelChart } from "../charts/FunnelChart.tsx";
import { Legend } from "../charts/common.tsx";
import { seriesColor } from "../charts/scale.ts";
import { DateRangePicker, EventPicker, Field, FieldInput } from "../components/fields.tsx";
import { CohortPicker } from "../components/CohortPicker.tsx";
import { FilterEditor } from "../components/FilterEditor.tsx";
import { NoEventsYet } from "../components/Snippets.tsx";
import { breakdownLabel, eventLabel, formatPercent, formatSeconds } from "../lib/format.ts";
import { keys, useEventNames } from "../lib/queries.ts";
import { funnelBody, normalizeFunnels, WINDOW_OPTIONS, type FunnelsState } from "../lib/report.ts";
import { useProjectZone, useShell } from "../lib/shell.tsx";
import { useUrlState } from "../lib/url-state.ts";

/** At most this many breakdown values are drawn (the table lists them all). */
const MAX_DRAWN = 5;

export function FunnelsView(): React.ReactElement {
  const { project, capabilities } = useShell();
  const maxSteps = capabilities.maxFunnelSteps || 6;
  const [state, setState] = useUrlState<FunnelsState>("q", (raw) =>
    normalizeFunnels(raw, maxSteps),
  );
  const names = useEventNames();

  // Pre-fill the two most frequent track events when the URL names no steps.
  React.useEffect(() => {
    if (state.steps.some(Boolean) || !names.data) return;
    const top = names.data
      .filter((e) => e.type === "track")
      .slice(0, 2)
      .map((e) => e.event);
    if (top.length === 2) setState((s) => ({ ...s, steps: top }));
  }, [names.data, state.steps, setState]);

  const projectZone = useProjectZone();
  const body = funnelBody(state, undefined, projectZone);
  const result = useQuery({
    queryKey: keys.report("funnel", project, body),
    queryFn: () => funnel(project, body!),
    enabled: !!project && body !== null,
    placeholderData: keepPreviousData,
  });
  const set = (patch: Partial<FunnelsState>) => setState((s) => ({ ...s, ...patch }));
  const noEvents = names.isSuccess && names.data.length === 0;

  const drawn: FunnelLine[] = result.data
    ? result.data.breakdown?.length
      ? result.data.breakdown.slice(0, MAX_DRAWN)
      : [result.data.overall]
    : [];
  const colors = drawn.map((_, i) => seriesColor(i));
  const unitWord = state.unit === "group" ? "accounts" : "people";

  return (
    <Page wide>
      <PageHeader
        title="Funnels"
        description={`How many ${unitWord} complete a sequence of steps, and how fast.`}
      />
      {noEvents ? (
        <SectionCard title="Get started">
          <NoEventsYet />
        </SectionCard>
      ) : (
        <div className="flex flex-col gap-4">
          <SectionCard title="Steps" bodyClassName="flex flex-col gap-4">
            <ol className="flex flex-col gap-2" aria-label="Funnel steps">
              {state.steps.map((step, i) => (
                <li key={i} className="flex items-center gap-2" data-testid="funnel-step-row">
                  <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted text-[12px] font-semibold">
                    {i + 1}
                  </span>
                  <EventPicker
                    label={`Step ${i + 1} event`}
                    value={step}
                    allowAny={false}
                    events={names.data}
                    onChange={(event) =>
                      set({ steps: state.steps.map((s, j) => (j === i ? event : s)) })
                    }
                  />
                  {state.steps.length > 2 && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove step ${i + 1}`}
                      icon={<X className="size-4" />}
                      onClick={() => set({ steps: state.steps.filter((_, j) => j !== i) })}
                    />
                  )}
                </li>
              ))}
            </ol>
            {state.steps.length < maxSteps && (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Plus className="size-4" />}
                  onClick={() => set({ steps: [...state.steps, ""] })}
                >
                  Add step
                </Button>
              </div>
            )}
            <FilterEditor
              value={state.where}
              onChange={(where) => set({ where })}
              event={state.steps[0]}
            />
            <div className="flex flex-wrap items-end gap-4 border-t border-border pt-4">
              <Field label="Conversion window">
                <Dropdown
                  value={String(state.windowMs)}
                  onValueChange={(v) => set({ windowMs: Number(v) })}
                  options={WINDOW_OPTIONS.map((w) => ({ value: String(w.value), label: w.label }))}
                  aria-label="Conversion window"
                  className="min-w-[120px]"
                />
              </Field>
              {capabilities.unorderedFunnels === true && (
                <Field label="Step order">
                  <Segmented<"ordered" | "unordered">
                    value={state.order}
                    onValueChange={(order) => set({ order })}
                    size="sm"
                    options={[
                      { value: "ordered", label: "In order" },
                      { value: "unordered", label: "Any order" },
                    ]}
                  />
                </Field>
              )}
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
              <Field label="Breakdown">
                <div className="flex items-center gap-1">
                  <FieldInput
                    label="Breakdown"
                    value={state.breakdown}
                    event={state.steps[0]}
                    placeholder="none (e.g. properties.variant)"
                    onChange={(breakdown) => set({ breakdown })}
                    className="w-[230px]"
                  />
                  {state.breakdown && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Clear breakdown"
                      icon={<X className="size-4" />}
                      onClick={() => set({ breakdown: "" })}
                    />
                  )}
                </div>
              </Field>
              <CohortPicker value={state.cohort} onChange={(cohort) => set({ cohort })} />
              <Field label="First step in">
                <DateRangePicker
                  value={state.range}
                  onChange={(range) => set({ range })}
                  maxDays={capabilities.maxRangeDays}
                  timeZone={projectZone}
                />
              </Field>
            </div>
          </SectionCard>

          <SectionCard title="Conversion" aria-label="Funnel chart">
            {body === null ? (
              <EmptyCard>Pick at least two steps.</EmptyCard>
            ) : result.isPending ? (
              <LoadingRow label="Running the funnel…" />
            ) : result.isError ? (
              <p className="text-[13px] text-destructive" role="alert">
                {errorMessage(result.error)}
              </p>
            ) : (result.data.overall.steps[0]?.count ?? 0) === 0 ? (
              <EmptyCard>Nobody did the first step in this range.</EmptyCard>
            ) : (
              <>
                <FunnelChart
                  lines={drawn}
                  colors={colors}
                  label={`Funnel of ${state.steps.filter(Boolean).map(eventLabel).join(" → ")}`}
                  loading={result.isFetching}
                />
                {drawn.length > 1 && (
                  <Legend
                    items={drawn.map((l, i) => ({
                      key: String(i),
                      label: breakdownLabel(l.breakdown),
                      color: colors[i]!,
                    }))}
                  />
                )}
              </>
            )}
          </SectionCard>

          {result.data && (result.data.overall.steps[0]?.count ?? 0) > 0 && (
            <SectionCard
              title={result.data.breakdown?.length ? "By breakdown" : "Step details"}
              flush
            >
              <FunnelTable
                lines={
                  result.data.breakdown?.length
                    ? [result.data.overall, ...result.data.breakdown]
                    : [result.data.overall]
                }
                breakdown={!!result.data.breakdown?.length}
              />
            </SectionCard>
          )}
        </div>
      )}
    </Page>
  );
}

function FunnelTable({ lines, breakdown }: { lines: FunnelLine[]; breakdown: boolean }) {
  const steps = lines[0]?.steps ?? [];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]" aria-label="Funnel results">
        <thead>
          <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
            {breakdown && (
              <th scope="col" className="px-4 py-2 font-medium">
                Breakdown
              </th>
            )}
            {steps.map((s, i) => (
              <th key={i} scope="col" className="px-4 py-2 text-right font-medium">
                {i + 1}. {s.label || eventLabel(s.event)}
              </th>
            ))}
            <th scope="col" className="px-4 py-2 text-right font-medium">
              Overall
            </th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, li) => {
            const last = line.steps[line.steps.length - 1];
            return (
              <tr key={li} className="border-b border-border last:border-0">
                {breakdown && (
                  <th scope="row" className="px-4 py-2 text-left font-medium">
                    {li === 0 ? "All" : breakdownLabel(line.breakdown)}
                  </th>
                )}
                {line.steps.map((s, i) => (
                  <td key={i} className="px-4 py-2 text-right tabular-nums">
                    <span className="font-semibold">{formatCount(s.count)}</span>
                    {i > 0 && (
                      <span className="block text-[11.5px] text-muted-foreground">
                        {formatPercent(s.stepConversion)} ·{" "}
                        {formatSeconds(s.avgSecondsFromPrevious)}
                      </span>
                    )}
                  </td>
                ))}
                <td className="px-4 py-2 text-right font-semibold tabular-nums">
                  {formatPercent(last?.conversion)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
