/**
 * Experiments: the flags seen in `Experiment Viewed` exposures (the flags bridge, ADR 0010), and
 * for the picked flag and conversion event the readout — conversion per variant with its 95 %
 * interval, lift against the control, p-value and significance — as a bar chart and a table.
 * Self-contained: its URL state, request body and chart live in this file.
 *
 * @module
 */

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  Badge,
  Dropdown,
  EmptyCard,
  formatCount,
  LoadingRow,
  Page,
  PageHeader,
  SectionCard,
} from "@xtandard/kit/ui";
import type { ExperimentReport, ExperimentReportVariant } from "../../bridges/flags.ts";
import { experimentReport, trends } from "../api.ts";
import { errorMessage } from "../types.ts";
import { seriesColor } from "../charts/scale.ts";
import { DateRangePicker, EventPicker, Field } from "../components/fields.tsx";
import { eventLabel, formatPercent, formatSeconds } from "../lib/format.ts";
import { normalizeRange, rangeBounds, type DateRange } from "../lib/range.ts";
import { keys, useEventNames } from "../lib/queries.ts";
import { WINDOW_OPTIONS } from "../lib/report.ts";
import { useProjectZone, useShell } from "../lib/shell.tsx";
import { useUrlState } from "../lib/url-state.ts";

const EXPOSURE_EVENT = "Experiment Viewed";
const DAY = 86_400_000;

/** The Experiments builder, as kept in the URL. */
interface ExperimentsState {
  flag: string;
  conversion: string;
  windowMs: number;
  /** `""` = the report's default control. */
  control: string;
  range: DateRange;
}

function normalizeExperiments(raw: unknown): ExperimentsState {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    flag: s(r.flag),
    conversion: s(r.conversion),
    windowMs: WINDOW_OPTIONS.some((w) => w.value === r.windowMs)
      ? (r.windowMs as number)
      : 14 * DAY,
    control: s(r.control),
    range: normalizeRange(r.range),
  };
}

export function ExperimentsView(): React.ReactElement {
  const { project, capabilities } = useShell();
  const zone = useProjectZone();
  const [state, setState] = useUrlState<ExperimentsState>("q", normalizeExperiments);
  const set = (patch: Partial<ExperimentsState>) => setState((s) => ({ ...s, ...patch }));
  const names = useEventNames();
  const bounds = rangeBounds(state.range, undefined, zone);

  // The flags exposed in range, by exposed people.
  const flagsBody = {
    ...bounds,
    interval: "week" as const,
    series: [{ event: EXPOSURE_EVENT, math: "uniques" as const }],
    breakdown: { field: "properties.flag", limit: 50 },
  };
  const flags = useQuery({
    queryKey: keys.report("experiment-flags", project, flagsBody),
    queryFn: () => trends(project, flagsBody),
    enabled: !!project,
    placeholderData: keepPreviousData,
  });
  const flagRows = (flags.data?.lines ?? [])
    .filter((l) => l.breakdown && l.breakdown !== "(none)" && l.breakdown !== "$other")
    .map((l) => ({ flag: l.breakdown!, exposed: l.total }));

  const body =
    state.flag && state.conversion
      ? {
          ...bounds,
          flag: state.flag,
          conversion: state.conversion,
          windowMs: state.windowMs,
          ...(state.control ? { control: state.control } : {}),
        }
      : null;
  const report = useQuery({
    queryKey: keys.report("experiment", project, body),
    queryFn: () => experimentReport(project, body!),
    enabled: !!project && body !== null,
    placeholderData: keepPreviousData,
  });

  return (
    <Page wide>
      <PageHeader
        title="Experiments"
        description="Flag variants compared on a conversion: rate, lift against the control and whether it is significant."
      />
      <div className="flex flex-col gap-4">
        <SectionCard title="Setup" bodyClassName="flex flex-wrap items-end gap-4">
          <Field label="Flag">
            <Dropdown
              value={state.flag}
              onValueChange={(flag) => set({ flag, control: "" })}
              options={[
                ...flagRows.map((f) => ({
                  value: f.flag,
                  label: f.flag,
                  description: `${formatCount(f.exposed)} exposed`,
                })),
                ...(state.flag && !flagRows.some((f) => f.flag === state.flag)
                  ? [{ value: state.flag, label: state.flag }]
                  : []),
              ]}
              placeholder="Pick a flag"
              aria-label="Flag"
              className="min-w-[180px]"
            />
          </Field>
          <Field label="Converted when they did">
            <EventPicker
              label="Conversion event"
              value={state.conversion}
              allowAny={false}
              events={names.data}
              onChange={(conversion) => set({ conversion })}
            />
          </Field>
          <Field label="Within">
            <Dropdown
              value={String(state.windowMs)}
              onValueChange={(v) => set({ windowMs: Number(v) })}
              options={WINDOW_OPTIONS.map((w) => ({ value: String(w.value), label: w.label }))}
              aria-label="Conversion window"
              className="min-w-[120px]"
            />
          </Field>
          {report.data && report.data.variants.length > 1 && (
            <Field label="Control">
              <Dropdown
                value={state.control || report.data.control || ""}
                onValueChange={(control) => set({ control })}
                options={report.data.variants.map((v) => ({ value: v.variant, label: v.variant }))}
                aria-label="Control variant"
                className="min-w-[120px]"
              />
            </Field>
          )}
          <Field label="Exposed in">
            <DateRangePicker
              value={state.range}
              onChange={(range) => set({ range })}
              maxDays={capabilities.maxRangeDays}
              timeZone={zone}
            />
          </Field>
        </SectionCard>

        {!state.flag ? (
          <SectionCard title="Flags" flush>
            {flags.isPending ? (
              <LoadingRow label="Looking for exposures…" />
            ) : flagRows.length === 0 ? (
              <EmptyCard className="m-4">
                No <span className="font-mono">{EXPOSURE_EVENT}</span> events in this range. Record
                exposures with <span className="font-mono">flagsExposureTracker(events)</span> as
                your flags provider's <span className="font-mono">onEvaluation</span>.
              </EmptyCard>
            ) : (
              <FlagTable rows={flagRows} onPick={(flag) => set({ flag, control: "" })} />
            )}
          </SectionCard>
        ) : (
          <SectionCard title="Readout" aria-label="Experiment readout" flush>
            {body === null ? (
              <EmptyCard className="m-4">Pick the conversion event.</EmptyCard>
            ) : report.isPending ? (
              <LoadingRow label="Reading the experiment…" />
            ) : report.isError ? (
              <p className="p-4 text-[13px] text-destructive" role="alert">
                {errorMessage(report.error)}
              </p>
            ) : report.data.exposed === 0 ? (
              <EmptyCard className="m-4">Nobody was exposed to this flag in this range.</EmptyCard>
            ) : (
              <Readout report={report.data} conversion={state.conversion} />
            )}
          </SectionCard>
        )}
      </div>
    </Page>
  );
}

function FlagTable({
  rows,
  onPick,
}: {
  rows: { flag: string; exposed: number }[];
  onPick: (flag: string) => void;
}) {
  return (
    <table className="w-full text-[13px]" aria-label="Flags with exposures">
      <thead>
        <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
          <th scope="col" className="px-4 py-2 font-medium">
            Flag
          </th>
          <th scope="col" className="px-4 py-2 text-right font-medium">
            Exposed
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.flag} className="border-b border-border last:border-0">
            <th scope="row" className="px-4 py-2 text-left font-medium">
              <button
                type="button"
                className="font-mono underline-offset-2 hover:underline"
                onClick={() => onPick(r.flag)}
              >
                {r.flag}
              </button>
            </th>
            <td className="px-4 py-2 text-right tabular-nums">{formatCount(r.exposed)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const signed = (ratio: number | null | undefined, digits = 1): string =>
  ratio === null || ratio === undefined
    ? "—"
    : `${ratio > 0 ? "+" : ratio < 0 ? "−" : ""}${formatPercent(Math.abs(ratio), digits)}`;

/** An absolute lift in rate points (`0.03` → `+3.0 pts`). */
const points = (diff: number): string =>
  `${diff > 0 ? "+" : diff < 0 ? "−" : ""}${(Math.abs(diff) * 100).toFixed(1)} pts`;

const pValue = (p: number | null | undefined): string =>
  p === null || p === undefined ? "—" : p < 0.001 ? "< 0.001" : p.toFixed(3);

function Readout({ report, conversion }: { report: ExperimentReport; conversion: string }) {
  const guidance = report.sampleSize;
  return (
    <div className="flex flex-col">
      <div className="p-4">
        <RateBars variants={report.variants} label={`Conversion to ${eventLabel(conversion)}`} />
      </div>
      <VariantTable report={report} />
      {guidance && (
        <p className="border-t border-border px-4 py-3 text-[12.5px] text-muted-foreground">
          {guidance.perVariant === null
            ? "Not enough conversions in the control to estimate the sample size yet."
            : `To detect a ${formatPercent(guidance.minDetectableEffect, 0)} relative lift over the control's ${formatPercent(guidance.baselineRate)} (α ${guidance.alpha}, power ${formatPercent(guidance.power, 0)}), each variant needs ${formatCount(guidance.perVariant)} exposed — ${guidance.sufficient ? "every variant has enough." : "keep the experiment running."}`}
        </p>
      )}
    </div>
  );
}

/** Horizontal bars of each variant's rate, with its confidence interval as a whisker. */
function RateBars({ variants, label }: { variants: ExperimentReportVariant[]; label: string }) {
  const max = Math.max(0.01, ...variants.map((v) => v.interval?.high ?? v.rate));
  const pct = (x: number) => `${Math.min(100, (x / max) * 100)}%`;
  return (
    <figure aria-label={label} className="flex flex-col gap-2">
      {variants.map((v, i) => (
        <div
          key={v.variant}
          className="grid grid-cols-[minmax(80px,160px)_1fr_64px] items-center gap-3"
        >
          <span className="truncate font-mono text-[12.5px]" title={v.variant}>
            {v.variant}
          </span>
          <div className="relative h-5 rounded bg-muted" role="presentation">
            <div
              className="absolute inset-y-0 left-0 rounded"
              style={{ width: pct(v.rate), background: seriesColor(i) }}
            />
            {v.interval && (
              <div
                className="absolute top-1/2 h-2 -translate-y-1/2 border-x-2 border-foreground/60"
                style={{
                  left: pct(v.interval.low),
                  width: `calc(${pct(v.interval.high)} - ${pct(v.interval.low)})`,
                }}
                title={`95 % interval ${formatPercent(v.interval.low)} – ${formatPercent(v.interval.high)}`}
              >
                <div className="absolute top-1/2 h-px w-full bg-foreground/60" />
              </div>
            )}
          </div>
          <span className="text-right text-[12.5px] font-semibold tabular-nums">
            {formatPercent(v.rate)}
          </span>
        </div>
      ))}
      <figcaption className="text-[11.5px] text-muted-foreground">
        {label}; whiskers are 95 % intervals.
      </figcaption>
    </figure>
  );
}

function VariantTable({ report }: { report: ExperimentReport }) {
  const head = "px-4 py-2 text-right font-medium";
  return (
    <div className="overflow-x-auto border-t border-border">
      <table className="w-full text-[13px]" aria-label="Experiment variants">
        <thead>
          <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
            <th scope="col" className="px-4 py-2 font-medium">
              Variant
            </th>
            <th scope="col" className={head}>
              Exposed
            </th>
            <th scope="col" className={head}>
              Converted
            </th>
            <th scope="col" className={head}>
              Rate
            </th>
            <th scope="col" className={head}>
              Lift
            </th>
            <th scope="col" className={head}>
              p-value
            </th>
            <th scope="col" className={head}>
              Time to convert
            </th>
          </tr>
        </thead>
        <tbody>
          {report.variants.map((v) => {
            const c = v.comparison;
            return (
              <tr key={v.variant} className="border-b border-border last:border-0">
                <th scope="row" className="px-4 py-2 text-left font-medium">
                  <span className="font-mono">{v.variant}</span>{" "}
                  {v.control ? (
                    <Badge>control</Badge>
                  ) : c?.significant ? (
                    <Badge className={c.absoluteLift > 0 ? "text-success" : "text-destructive"}>
                      significant
                    </Badge>
                  ) : c?.test === "insufficient" ? (
                    <Badge className="text-muted-foreground">too few to test</Badge>
                  ) : null}
                </th>
                <td className="px-4 py-2 text-right tabular-nums">{formatCount(v.exposed)}</td>
                <td className="px-4 py-2 text-right tabular-nums">{formatCount(v.converted)}</td>
                <td className="px-4 py-2 text-right tabular-nums">
                  <span className="font-semibold">{formatPercent(v.rate)}</span>
                  {v.interval && (
                    <span className="block text-[11.5px] text-muted-foreground">
                      {formatPercent(v.interval.low)} – {formatPercent(v.interval.high)}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">
                  {c ? (
                    <>
                      <span className="font-semibold">{signed(c.relativeLift)}</span>
                      <span className="block text-[11.5px] text-muted-foreground">
                        {points(c.absoluteLift)}
                      </span>
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">{pValue(c?.pValue)}</td>
                <td className="px-4 py-2 text-right tabular-nums">
                  {formatSeconds(v.avgSecondsToConvert)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
