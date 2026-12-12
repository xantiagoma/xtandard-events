/**
 * The cohort picker of the report views (ADR 0016): "Everyone" or one saved cohort of the project.
 * Renders nothing when the store has no cohorts (`capabilities.cohorts`).
 *
 * @module
 */

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Dropdown } from "@xtandard/kit/ui";
import { listCohorts } from "../api.ts";
import { keys } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";
import { Field } from "./fields.tsx";

const EVERYONE = "__everyone";

/** The project's saved cohorts (the picker and the Cohorts view share the query). */
export function useCohortList() {
  const { project, capabilities } = useShell();
  return useQuery({
    queryKey: keys.cohorts(project),
    queryFn: () => listCohorts(project),
    enabled: !!project && capabilities.cohorts === true,
    staleTime: 30_000,
  });
}

/** A "Cohort" field: `value` is a saved cohort id, `""` for everyone. */
export function CohortPicker({
  value,
  onChange,
  label = "Cohort",
}: {
  value: string;
  onChange: (cohort: string) => void;
  /** The field label (Retention says "Saved cohort": its rows are cohorts too). */
  label?: string;
}): React.ReactElement | null {
  const { capabilities } = useShell();
  const cohorts = useCohortList();
  if (capabilities.cohorts !== true) return null;
  const list = cohorts.data ?? [];
  const known = !value || list.some((c) => c.id === value);
  return (
    <Field label={label}>
      <Dropdown
        value={value || EVERYONE}
        onValueChange={(v) => onChange(v === EVERYONE ? "" : v)}
        options={[
          { value: EVERYONE, label: "Everyone" },
          ...list.map((c) => ({ value: c.id, label: c.name })),
          // A deleted (or not yet loaded) cohort named in the URL.
          ...(known ? [] : [{ value, label: cohorts.isPending ? "…" : "Unknown cohort" }]),
        ]}
        aria-label={label}
        className="min-w-[160px]"
      />
    </Field>
  );
}
