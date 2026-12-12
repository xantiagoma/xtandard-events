/**
 * Insights: the trends builder. Up to five series (event × math), an interval, one breakdown field,
 * property filters and a date range, all kept in the URL (`?q=`). The result draws as a line or bar
 * chart with a toggleable legend, and as a table (total, trend and every bucket).
 *
 * @module
 */

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import {
  Button,
  cn,
  Dropdown,
  EmptyCard,
  formatCount,
  formatNumber,
  LoadingRow,
  Page,
  PageHeader,
  SectionCard,
  Segmented,
} from "@xtandard/kit/ui";
import { trends } from "../api.ts";
import type { Interval, TrendsLine, TrendsResult } from "../types.ts";
import { errorMessage } from "../types.ts";
import { BarChart, LineChart } from "../charts/TimeChart.tsx";
import { Legend } from "../charts/common.tsx";
import { Sparkline } from "../charts/Sparkline.tsx";
import { seriesColor } from "../charts/scale.ts";
import {
  DateRangePicker,
  EventPicker,
  Field,
  FieldInput,
  TimeZonePicker,
} from "../components/fields.tsx";
import { CohortPicker } from "../components/CohortPicker.tsx";
import { FilterEditor } from "../components/FilterEditor.tsx";
import { NoEventsYet } from "../components/Snippets.tsx";
import { breakdownLabel, bucketLabel, eventLabel } from "../lib/format.ts";
import { keys, useEventNames } from "../lib/queries.ts";
import {
  MATH_OPTIONS,
  normalizeInsights,
  trendsBody,
  type InsightsState,
  type MathKey,
} from "../lib/report.ts";
import { useProjectZone, useShell } from "../lib/shell.tsx";
import { useUrlState } from "../lib/url-state.ts";

const LETTERS = "ABCDE";

/** Chart lines: label, color, values. */
export function chartLines(result: TrendsResult | undefined) {
  return (result?.lines ?? []).map((line, i) => ({
    key: `${line.series}:${line.breakdown ?? ""}`,
    label:
      line.breakdown !== undefined
        ? `${line.label} · ${breakdownLabel(line.breakdown)}`
        : line.label,
    color: seriesColor(i),
    values: line.buckets.map((b) => b.value),
    line,
  }));
}

export function InsightsView(): React.ReactElement {
  const { project, capabilities } = useShell();
  const [state, setState] = useUrlState<InsightsState>("q", (raw) => normalizeInsights(raw));
  const names = useEventNames();
  const [hidden, setHidden] = React.useState<Set<string>>(new Set());

  const projectZone = useProjectZone();
  const timeZone = state.timeZone || projectZone;
  const body = trendsBody(state, eventLabel, undefined, projectZone);
  const result = useQuery({
    queryKey: keys.report("trends", project, body),
    queryFn: () => trends(project, body!),
    enabled: !!project && body !== null,
    placeholderData: keepPreviousData,
  });

  const set = (patch: Partial<InsightsState>) => setState((s) => ({ ...s, ...patch }));
  const setSeries = (i: number, patch: Partial<InsightsState["series"][number]>) =>
    setState((s) => ({ ...s, series: s.series.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));

  const noEvents = names.isSuccess && names.data.length === 0;
  const lines = chartLines(result.data);
  const visible = lines.filter((l) => !hidden.has(l.key));
  const buckets = result.data?.lines[0]?.buckets.map((b) => b.at) ?? [];
  const isSum = state.series.some((s) => s.math === "sum");
  const fmt = isSum ? (v: number) => formatNumber(v, 2) : undefined;
  const Chart = state.chart === "bar" ? BarChart : LineChart;

  return (
    <Page wide>
      <PageHeader
        title="Insights"
        description="Trends of events, people and accounts over time."
        actions={
          <Segmented<"line" | "bar">
            value={state.chart}
            onValueChange={(chart) => set({ chart })}
            size="sm"
            options={[
              { value: "line", label: "Line", "aria-label": "Line chart" },
              { value: "bar", label: "Bar", "aria-label": "Bar chart" },
            ]}
          />
        }
      />
      {noEvents ? (
        <SectionCard title="Get started">
          <NoEventsYet />
        </SectionCard>
      ) : (
        <div className="flex flex-col gap-4">
          <SectionCard title="Query" bodyClassName="flex flex-col gap-4">
            <div className="flex flex-col gap-2" role="group" aria-label="Series">
              {state.series.map((s, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2" data-testid="series-row">
                  <span
                    className="grid size-6 shrink-0 place-items-center rounded-md text-[12px] font-bold text-background"
                    style={{ background: seriesColor(i) }}
                    aria-hidden
                  >
                    {LETTERS[i]}
                  </span>
                  <EventPicker
                    label={`Series ${LETTERS[i]} event`}
                    value={s.event}
                    events={names.data}
                    onChange={(event) => setSeries(i, { event })}
                  />
                  <Dropdown
                    value={s.math}
                    onValueChange={(math) => setSeries(i, { math: math as MathKey })}
                    options={MATH_OPTIONS.map((m) => ({ value: m.value, label: m.label }))}
                    aria-label={`Series ${LETTERS[i]} math`}
                    className="min-w-[160px]"
                  />
                  {s.math === "sum" && (
                    <FieldInput
                      label={`Series ${LETTERS[i]} property`}
                      value={s.property ?? ""}
                      event={s.event}
                      placeholder="properties.total"
                      onChange={(property) => setSeries(i, { property })}
                      className="w-[200px]"
                    />
                  )}
                  {state.series.length > 1 && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove series ${LETTERS[i]}`}
                      icon={<X className="size-4" />}
                      onClick={() => set({ series: state.series.filter((_, j) => j !== i) })}
                    />
                  )}
                </div>
              ))}
              {state.series.length < 5 && (
                <div>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<Plus className="size-4" />}
                    onClick={() =>
                      set({ series: [...state.series, { event: "$any", math: "total" }] })
                    }
                  >
                    Add series
                  </Button>
                </div>
              )}
            </div>
            <FilterEditor
              value={state.where}
              onChange={(where) => set({ where })}
              event={state.series[0]?.event}
            />
            <div className="flex flex-wrap items-end gap-4 border-t border-border pt-4">
              <Field label="Breakdown">
                <div className="flex items-center gap-1">
                  <FieldInput
                    label="Breakdown"
                    value={state.breakdown}
                    event={state.series[0]?.event}
                    placeholder="none (e.g. country)"
                    onChange={(breakdown) => set({ breakdown })}
                    className="w-[210px]"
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
              <CohortPicker value={state.cohort} onChange={(cohort) => set({ cohort })} />
              <Field label="Date range">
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
          </SectionCard>

          <SectionCard
            title="Trend"
            description={result.data?.fromRollups ? "Answered from daily rollups." : undefined}
            aria-label="Trend chart"
          >
            {body === null ? (
              <EmptyCard>
                Finish the query: every series needs an event (and a property to sum).
              </EmptyCard>
            ) : result.isPending ? (
              <LoadingRow label="Running the query…" />
            ) : result.isError ? (
              <p className="text-[13px] text-destructive" role="alert">
                {errorMessage(result.error)}
              </p>
            ) : lines.length === 0 ? (
              <EmptyCard>No matching events in this range.</EmptyCard>
            ) : (
              <>
                <Chart
                  buckets={buckets}
                  series={visible}
                  interval={state.interval}
                  label={`Trends, ${state.interval === "week" ? "weekly" : "daily"}`}
                  formatValue={fmt}
                  loading={result.isFetching}
                />
                <Legend
                  items={lines}
                  hidden={hidden}
                  onToggle={(key) =>
                    setHidden((h) => {
                      const next = new Set(h);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                />
              </>
            )}
          </SectionCard>

          {result.data && lines.length > 0 && (
            <SectionCard title="Results" flush>
              <TrendsTable
                lines={lines}
                buckets={buckets}
                interval={state.interval}
                breakdown={!!state.breakdown}
                isSum={isSum}
              />
            </SectionCard>
          )}
        </div>
      )}
    </Page>
  );
}

function TrendsTable({
  lines,
  buckets,
  interval,
  breakdown,
  isSum,
}: {
  lines: ReturnType<typeof chartLines>;
  buckets: string[];
  interval: Interval;
  breakdown: boolean;
  isSum: boolean;
}) {
  const fmt = (v: number) => (isSum ? formatNumber(v, 2) : formatCount(v));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]" aria-label="Trends results">
        <thead>
          <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
            <th scope="col" className="sticky left-0 bg-card px-4 py-2 font-medium">
              Series
            </th>
            {breakdown && (
              <th scope="col" className="px-3 py-2 font-medium">
                Breakdown
              </th>
            )}
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Total
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              <span className="sr-only">Trend</span>
            </th>
            {buckets.map((at) => (
              <th
                key={at}
                scope="col"
                className="whitespace-nowrap px-3 py-2 text-right font-medium"
              >
                {bucketLabel(at, interval)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map(({ key, line, color, values }) => (
            <tr key={key} className="border-b border-border last:border-0" data-testid="trends-row">
              <th scope="row" className="sticky left-0 bg-card px-4 py-2 text-left font-medium">
                <span className="flex items-center gap-2">
                  <span className="size-2.5 shrink-0 rounded-sm" style={{ background: color }} />
                  <span className="truncate">{line.label}</span>
                </span>
              </th>
              {breakdown && (
                <td className={cn("px-3 py-2", lineIsNone(line) && "text-muted-foreground")}>
                  {breakdownLabel(line.breakdown)}
                </td>
              )}
              <td className="px-3 py-2 text-right font-semibold tabular-nums">{fmt(line.total)}</td>
              <td className="px-3 py-2">
                <Sparkline values={values} color={color} width={80} height={20} />
              </td>
              {line.buckets.map((b) => (
                <td key={b.at} className="px-3 py-2 text-right tabular-nums text-muted-foreground">
                  {fmt(b.value)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const lineIsNone = (line: TrendsLine) => line.breakdown === "(none)" || line.breakdown === "$other";
