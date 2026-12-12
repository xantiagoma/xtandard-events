/**
 * Small form pieces for the report builders: a labelled field, the event picker, the field
 * (property path) input with suggestions, the date range picker, the time-zone picker.
 *
 * @module
 */

import * as React from "react";
import { cn, Dropdown, formatCompact, TextInput } from "@xtandard/kit/ui";
import { FILTER_FIELDS } from "../../store/contract.ts";
import type { EventNameStat } from "../types.ts";
import { eventLabel } from "../lib/format.ts";
import { usePropertyKeys } from "../lib/queries.ts";
import { timeZoneNames } from "../../reports/zone.ts";
import { RANGE_PRESETS, type DateRange, isoDay, rangeDays } from "../lib/range.ts";

/** A label above a control. */
export function Field({
  label,
  htmlFor,
  children,
  className,
}: {
  label: string;
  htmlFor?: string;
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <label
        htmlFor={htmlFor}
        className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground"
      >
        {label}
      </label>
      {children}
    </div>
  );
}

/** Pick an event name (by volume), with "Any event" first when `allowAny`. */
export function EventPicker({
  value,
  onChange,
  events,
  allowAny = true,
  label = "Event",
  className,
}: {
  value: string;
  onChange: (event: string) => void;
  events: EventNameStat[] | undefined;
  allowAny?: boolean;
  label?: string;
  className?: string;
}): React.ReactElement {
  const options = [
    ...(allowAny
      ? [{ value: "$any", label: "Any event", description: "track, page and screen" }]
      : []),
    ...(events ?? [])
      .filter((e) => e.type === "track" || e.type === "page" || e.type === "screen")
      .map((e) => ({
        value: e.event,
        label: eventLabel(e.event),
        description: `${formatCompact(e.count)} events`,
      })),
  ];
  // Keep an unknown current value selectable (a URL from another project, a new event).
  if (value && !options.some((o) => o.value === value))
    options.push({ value, label: eventLabel(value), description: "" });
  return (
    <Dropdown
      value={value}
      onValueChange={onChange}
      options={options}
      placeholder="Pick an event"
      aria-label={label}
      className={cn("min-w-[180px]", className)}
    />
  );
}

/**
 * A free-text field path (`country`, `properties.plan`, `context.page.path`) with suggestions: the
 * top-level fields and the property keys seen for `event`.
 */
export function FieldInput({
  value,
  onChange,
  event,
  label,
  placeholder = "properties.plan",
  className,
  id,
}: {
  value: string;
  onChange: (field: string) => void;
  event?: string;
  label: string;
  placeholder?: string;
  className?: string;
  id?: string;
}): React.ReactElement {
  const listId = `${React.useId()}-fields`;
  const keys = usePropertyKeys(event).data ?? [];
  const suggestions = [
    ...FILTER_FIELDS,
    ...keys.map((k) => (k.startsWith("properties.") ? k : `properties.${k}`)),
  ];
  return (
    <>
      <TextInput
        id={id}
        aria-label={label}
        value={value}
        placeholder={placeholder}
        list={listId}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        className={cn("font-mono text-[12.5px]", className)}
      />
      <datalist id={listId}>
        {[...new Set(suggestions)].map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </>
  );
}

/** The date range: a preset menu, plus two day inputs for a custom range. */
export function DateRangePicker({
  value,
  onChange,
  maxDays = 366,
  timeZone = "UTC",
}: {
  value: DateRange;
  onChange: (range: DateRange) => void;
  maxDays?: number;
  /** The zone whose local days the range counts (presets end today there). */
  timeZone?: string;
}): React.ReactElement {
  const presets = RANGE_PRESETS.filter((p) => p.days <= maxDays);
  const days = rangeDays(value, Date.now(), timeZone);
  const fromDay = value.from ?? isoDay(days.from);
  const toDay = value.to ?? isoDay(days.to);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Dropdown
        value={value.preset}
        onValueChange={(preset) =>
          onChange(
            preset === "custom"
              ? { preset: "custom", from: fromDay, to: toDay }
              : { preset: preset as DateRange["preset"] },
          )
        }
        options={[
          ...presets.map((p) => ({ value: p.value, label: p.label })),
          { value: "custom", label: "Custom range" },
        ]}
        aria-label="Date range"
        className="min-w-[150px]"
      />
      {value.preset === "custom" && (
        <>
          <TextInput
            type="date"
            aria-label="From"
            value={fromDay}
            max={toDay}
            onChange={(e) => e.target.value && onChange({ ...value, from: e.target.value })}
            className="w-[150px]"
          />
          <span className="text-muted-foreground">→</span>
          <TextInput
            type="date"
            aria-label="To"
            value={toDay}
            min={fromDay}
            onChange={(e) => e.target.value && onChange({ ...value, to: e.target.value })}
            className="w-[150px]"
          />
        </>
      )}
    </div>
  );
}

let zoneOptions: { value: string; label: string }[] | null = null;

/** Every zone the runtime knows, as dropdown options (computed once). */
function allZones(): { value: string; label: string }[] {
  zoneOptions ??= timeZoneNames().map((z) => ({ value: z, label: z.replaceAll("_", " ") }));
  return zoneOptions;
}

/**
 * An IANA time-zone select (ADR 0014). With `projectZone`, the first option (`""`) follows the
 * project's zone; without it, a zone must be picked.
 */
export function TimeZonePicker({
  value,
  onChange,
  projectZone,
  disabled,
  label = "Time zone",
  className,
}: {
  value: string;
  onChange: (timeZone: string) => void;
  projectZone?: string;
  disabled?: boolean;
  label?: string;
  className?: string;
}): React.ReactElement {
  const options = [
    ...(projectZone === undefined
      ? []
      : [{ value: "", label: `Project (${projectZone.replaceAll("_", " ")})` }]),
    ...allZones(),
  ];
  if (value && !options.some((o) => o.value === value)) options.push({ value, label: value });
  return (
    <Dropdown
      value={value}
      onValueChange={onChange}
      options={options}
      disabled={disabled}
      aria-label={label}
      className={cn("min-w-[200px]", className)}
    />
  );
}
