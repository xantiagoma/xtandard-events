/**
 * Live: the event stream. Shows the latest events, then polls the keyset cursor (`after`) every
 * 2 seconds and prepends what arrived (highlighted). Pause stops polling; the event filter restarts
 * the stream for one event name.
 *
 * @module
 */

import * as React from "react";
import { Pause, Play } from "lucide-react";
import {
  Button,
  Dropdown,
  EmptyCard,
  formatCount,
  LoadingRow,
  Page,
  PageHeader,
  SectionCard,
} from "@xtandard/kit/ui";
import { listEvents } from "../api.ts";
import type { StoredEvent } from "../types.ts";
import { errorMessage } from "../types.ts";
import { Sparkline } from "../charts/Sparkline.tsx";
import { EventList } from "../components/EventList.tsx";
import { NoEventsYet } from "../components/Snippets.tsx";
import { eventLabel } from "../lib/format.ts";
import { useEventNames } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";

/** Poll interval of the stream. */
export const LIVE_POLL_MS = 2_000;
/** Most events kept on screen. */
const KEEP = 200;
/** Polls kept for the arrivals sparkline (one minute). */
const RATE_WINDOW = 30;

interface LiveState {
  events: StoredEvent[];
  fresh: Set<string>;
  cursor: string | null;
  loading: boolean;
  error: string | null;
  rate: number[];
  received: number;
}

const INITIAL: LiveState = {
  events: [],
  fresh: new Set(),
  cursor: null,
  loading: true,
  error: null,
  rate: [],
  received: 0,
};

export function LiveView(): React.ReactElement {
  const { project, go, can, viewer } = useShell();
  const names = useEventNames();
  const [paused, setPaused] = React.useState(false);
  const [filter, setFilter] = React.useState("");
  const [state, setState] = React.useState<LiveState>(INITIAL);
  const pausedRef = React.useRef(paused);
  pausedRef.current = paused;

  React.useEffect(() => {
    let alive = true;
    let cursor: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const event = filter || undefined;
    setState(INITIAL);

    const poll = async () => {
      if (!alive) return;
      if (!pausedRef.current && cursor !== null) {
        try {
          const page = await listEvents(project, { after: cursor, event, limit: 100 });
          if (!alive) return;
          cursor = page.next ?? cursor;
          const arrived = [...page.items].reverse(); // the stream answers oldest first
          setState((s) => {
            const seen = new Set(s.events.map((e) => e.id));
            const fresh = arrived.filter((e) => !seen.has(e.id));
            return {
              ...s,
              cursor,
              error: null,
              events: [...fresh, ...s.events].slice(0, KEEP),
              fresh: new Set(fresh.map((e) => e.id)),
              rate: [...s.rate, fresh.length].slice(-RATE_WINDOW),
              received: s.received + fresh.length,
            };
          });
        } catch (error) {
          if (alive) setState((s) => ({ ...s, error: errorMessage(error) }));
        }
      }
      if (alive) timer = setTimeout(poll, LIVE_POLL_MS);
    };

    void (async () => {
      try {
        // Start the stream first so nothing that lands during the backlog fetch is missed (dupes are dropped).
        const start = await listEvents(project, { after: "", event, limit: 1 });
        const backlog = await listEvents(project, { event, limit: 50 });
        if (!alive) return;
        cursor = start.next ?? "";
        setState((s) => ({ ...s, cursor, loading: false, events: backlog.items }));
      } catch (error) {
        if (alive) setState((s) => ({ ...s, loading: false, error: errorMessage(error) }));
      }
      if (alive) timer = setTimeout(poll, LIVE_POLL_MS);
    })();

    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [project, filter]);

  const options = [
    { value: "", label: "All events" },
    ...(names.data ?? []).map((e) => ({ value: e.event, label: eventLabel(e.event) })),
  ];
  const personLinks = can("persons:read") && !viewer;

  return (
    <Page wide>
      <PageHeader
        title="Live"
        description="Events as they arrive, refreshed every 2 seconds."
        actions={
          <div className="flex items-center gap-2">
            <Dropdown
              value={filter}
              onValueChange={setFilter}
              options={options}
              aria-label="Filter by event"
              className="min-w-[170px]"
            />
            <Button
              variant={paused ? "primary" : "secondary"}
              icon={paused ? <Play className="size-4" /> : <Pause className="size-4" />}
              onClick={() => setPaused(!paused)}
            >
              {paused ? "Resume" : "Pause"}
            </Button>
          </div>
        }
      />
      <SectionCard
        title={
          <span className="flex items-center gap-2">
            <span
              className={
                paused
                  ? "size-2 rounded-full bg-muted-foreground"
                  : "size-2 animate-pulse rounded-full bg-success"
              }
              aria-hidden
            />
            {paused ? "Paused" : "Streaming"}
          </span>
        }
        aria-label="Live events"
        flush
        actions={
          <span
            className="flex items-center gap-2 text-[12px] text-muted-foreground"
            aria-live="polite"
            data-testid="live-received"
          >
            <Sparkline
              values={state.rate.length > 1 ? state.rate : [0, 0]}
              width={72}
              height={18}
            />
            {formatCount(state.received)} new
          </span>
        }
      >
        {state.error && (
          <p className="border-b border-border px-4 py-2 text-[13px] text-destructive" role="alert">
            {state.error}
          </p>
        )}
        {state.loading ? (
          <LoadingRow label="Connecting…" />
        ) : state.events.length === 0 ? (
          filter ? (
            <EmptyCard className="m-4">Waiting for “{eventLabel(filter)}”…</EmptyCard>
          ) : (
            <NoEventsYet />
          )
        ) : (
          <EventList
            events={state.events}
            label="Live events"
            freshIds={state.fresh}
            onPerson={personLinks ? (d) => go("/people", { search: d }) : undefined}
          />
        )}
      </SectionCard>
    </Page>
  );
}
