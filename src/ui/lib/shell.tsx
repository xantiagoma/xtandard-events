/**
 * The shell context: the resolved `/config`, the active project, the viewer scope and what the
 * caller may do. Views read it instead of prop-drilling.
 *
 * @module
 */

import * as React from "react";
import type { EventStoreCapabilities, PanelAction, PanelConfig, ViewerScope } from "../types.ts";

/** Actions that change data (hidden on a readonly panel). */
export const MUTATING_ACTIONS: ReadonlySet<string> = new Set([
  "persons:write",
  "projects:write",
  "projects:delete",
  "keys:write",
  "viewer-token:create",
  "cohorts:write",
]);

/** Everything a view needs from the shell. */
export interface Shell {
  config: PanelConfig;
  /** The active project id (`""` when the caller can see none). */
  project: string;
  /** Viewer-token chrome (ADR 0008): the token's scope, else `null`. */
  viewer: ViewerScope | null;
  readonly: boolean;
  /** The store's capabilities (defaults when `/config` lists none). */
  capabilities: EventStoreCapabilities;
  /** The caller may run `action` (and, for writes, the panel is not read-only). */
  can: (action: PanelAction) => boolean;
  /** In-app navigation (keeps the project, honours the nav guard). */
  go: (path: string, params?: Record<string, string>) => void;
}

/** The 0.1 store defaults, used until `/config` says otherwise. */
export const DEFAULT_CAPS: EventStoreCapabilities = {
  rollups: true,
  trends: true,
  funnels: true,
  retention: true,
  timelines: true,
  exactUniques: true,
  sql: true,
  maxFunnelSteps: 6,
  maxRangeDays: 366,
  unorderedFunnels: false,
  cohorts: false,
  paths: false,
};

/**
 * Whether `config` lets the caller run `action`: `allowed` lists it (absent = everything), and a
 * readonly panel never allows a write. Viewers are closed: only what `allowed` lists.
 */
export function canPerform(
  config: Pick<PanelConfig, "readonly" | "allowed" | "viewer">,
  action: PanelAction,
): boolean {
  if (config.readonly && MUTATING_ACTIONS.has(action)) return false;
  if (!config.allowed) return !config.viewer || action === "events:read";
  return config.allowed.includes(action);
}

export const ShellContext = React.createContext<Shell | null>(null);

/** The active project's report time zone (`"UTC"` until `/config` says otherwise). */
export function useProjectZone(): string {
  const { config, project } = useShell();
  return config.projects?.find((p) => p.id === project)?.timezone ?? "UTC";
}

/** The shell of the enclosing App. */
export function useShell(): Shell {
  const ctx = React.useContext(ShellContext);
  if (!ctx) throw new Error("useShell must be used within the events App");
  return ctx;
}
