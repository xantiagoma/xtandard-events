/**
 * Shared TanStack Query hooks and cache keys for the views. Every key starts with the project so a
 * project switch never shows another project's data.
 *
 * @module
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@xtandard/kit/ui";
import { eventNames, propertyKeys } from "../api.ts";
import { errorMessage } from "../types.ts";
import { useShell } from "./shell.tsx";

/** Cache keys (invalidate by prefix after mutations). */
export const keys = {
  config: ["config"] as const,
  projects: ["projects"] as const,
  eventNames: (project: string) => ["event-names", project] as const,
  propertyKeys: (project: string, event?: string) =>
    ["property-keys", project, event ?? ""] as const,
  report: (kind: string, project: string, body: unknown) =>
    ["report", kind, project, body] as const,
  persons: (project: string) => ["persons", project] as const,
  person: (project: string, id: string) => ["person", project, id] as const,
  groups: (project: string) => ["groups", project] as const,
  group: (project: string, id: string) => ["group", project, id] as const,
  events: (project: string) => ["events", project] as const,
  keys: (project: string) => ["keys", project] as const,
  cohorts: (project: string) => ["cohorts", project] as const,
  cohortMembers: (project: string, id: string, cursor: string) =>
    ["cohort-members", project, id, cursor] as const,
};

/** The project's event names (pickers), by volume. */
export function useEventNames() {
  const { project } = useShell();
  return useQuery({
    queryKey: keys.eventNames(project),
    queryFn: () => eventNames(project),
    enabled: !!project,
    staleTime: 60_000,
  });
}

/** Property keys seen recently (filters, breakdowns), optionally for one event. */
export function usePropertyKeys(event?: string) {
  const { project } = useShell();
  const ev = event && event !== "$any" ? event : undefined;
  return useQuery({
    queryKey: keys.propertyKeys(project, ev),
    queryFn: () => propertyKeys(project, ev),
    enabled: !!project,
    staleTime: 60_000,
  });
}

/** Options for {@link useWrite}. */
export interface WriteOptions<V, R> {
  /** Toast on success (string, or built from the variables / result). */
  success: string | ((vars: V, result: R) => string);
  /** Toast title on failure; the server's message is the detail. */
  error: string;
  /** Query key prefixes to invalidate. */
  invalidate?: readonly (readonly unknown[])[];
  /** Runs after the caches are invalidated (close a dialog…). */
  onSuccess?: (result: R, vars: V) => void;
}

/** A write with toasts and cache invalidation. */
export function useWrite<V, R = unknown>(fn: (vars: V) => Promise<R>, options: WriteOptions<V, R>) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: fn,
    onSuccess: async (result, vars) => {
      await Promise.all(
        (options.invalidate ?? []).map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
      toast.add(
        "success",
        typeof options.success === "function" ? options.success(vars, result) : options.success,
      );
      options.onSuccess?.(result, vars);
    },
    onError: (error) => toast.add("error", options.error, errorMessage(error)),
  });
}
