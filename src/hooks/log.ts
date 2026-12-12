/**
 * `@xtandard/events/hooks/log` — a reference hook that logs ingest batches, identity merges,
 * data-rights operations and config writes.
 *
 * The simplest consumer of the hooks seam: a starting point for your own `after` side effects
 * and handy for local debugging (`json: true` prints one JSON object per line). `ingest` events
 * are summarized (counts and event names), never dumped whole, and never log the client IP or
 * user agent. Zero dependencies.
 *
 * @example
 * ```ts
 * import { createEvents } from "@xtandard/events";
 * import { createLogHook } from "@xtandard/events/hooks/log";
 *
 * createEvents({ store, hooks: createLogHook({ json: true }) });
 * ```
 *
 * @module
 */

import * as kit from "@xtandard/kit/hooks/log";
import { maskKey } from "../bridges/events.ts";
import type { AfterEvent, BeforeEvent, EventsHooks } from "./contract.ts";

/**
 * Options for {@link createLogHook}: `log` (default `console.log`), `includeBefore` (default
 * `false`), `json` (one `{ source, phase, ...event }` object per line) and `format`. The default
 * text line is `[@xtandard/events] <phase> <type> <project>` + the JSON payload.
 */
export type LogHookOptions = Omit<
  kit.LogHookOptions<BeforeEvent, AfterEvent>,
  "source" | "describe"
>;

/** The project an event belongs to, for the text line. */
function projectOf(event: BeforeEvent | AfterEvent): string {
  if (event.type.startsWith("project.")) return (event as { project: { id: string } }).project.id;
  if (event.type.startsWith("key.")) return (event as { key: { project: string } }).key.project;
  return (event as { project: string }).project;
}

/**
 * `ingest` events carry whole batches: log a summary instead. The request's client IP and user
 * agent (`meta.ip`, `meta.userAgent`, `meta.context.ip`) are never logged, whatever the project's
 * `ipMode`; write keys are masked (`wk_a1b2…`).
 */
function summarize<E extends BeforeEvent | AfterEvent>(event: E): E {
  if (event.type !== "ingest") return event;
  const names = [...new Set(event.events.map((e) => e.event))];
  const { events, ...rest } = event;
  const summary: Record<string, unknown> = { ...rest, count: events.length, names };
  if ("writeKey" in event && event.writeKey !== null) summary.writeKey = maskKey(event.writeKey);
  if ("meta" in event) {
    const { ip: _ip, userAgent: _ua, context, ...meta } = event.meta;
    if (meta.writeKey !== undefined) meta.writeKey = maskKey(meta.writeKey);
    if (context) {
      const { ip: _contextIp, ...safeContext } = context;
      summary.meta = { ...meta, context: safeContext };
    } else summary.meta = meta;
  }
  return summary as unknown as E;
}

/**
 * Build a hook that logs each event. Never throws from `before`, so it never denies anything — it
 * is a pure observer.
 */
export function createLogHook(options: LogHookOptions = {}): EventsHooks {
  const { format, ...rest } = options;
  const inner = kit.createLogHook<BeforeEvent, AfterEvent>({
    ...rest,
    ...(format ? { format } : {}),
    source: "@xtandard/events",
    describe: projectOf,
  });
  return {
    after: (event) => inner.after?.(summarize(event)),
    ...(inner.before ? { before: (event: BeforeEvent) => inner.before?.(summarize(event)) } : {}),
  };
}
