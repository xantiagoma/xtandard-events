/**
 * An event list (timelines, the live stream): one row per event with its time, name, who did it and
 * a few properties; a row expands to show properties, traits and context. Timelines page with
 * infinite scroll (an IntersectionObserver on a sentinel, plus a "Load more" button).
 *
 * @module
 */

import * as React from "react";
import { ChevronRight } from "lucide-react";
import { Badge, Button, cn, formatDateTime, Mono, relativeTime } from "@xtandard/kit/ui";
import type { StoredEvent } from "../types.ts";
import { displayValue, eventLabel } from "../lib/format.ts";
import { KeyValueTable } from "./JsonView.tsx";

const TYPE_TONE: Record<string, string> = {
  track: "",
  page: "text-info",
  screen: "text-info",
  identify: "text-success",
  group: "text-warning",
  alias: "text-muted-foreground",
};

/** A one-line preview of an event's properties. */
export function propertyPreview(e: StoredEvent, max = 3): string {
  const entries = Object.entries(e.properties ?? {}).slice(0, max);
  return entries.map(([k, v]) => `${k}: ${displayValue(v)}`).join(" · ");
}

function EventRow({
  event,
  onPerson,
  showPerson,
  fresh,
}: {
  event: StoredEvent;
  onPerson?: (distinctId: string) => void;
  showPerson: boolean;
  fresh?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const panelId = `evt-${event.id}`;
  return (
    <li
      className={cn("border-b border-border last:border-0", fresh && "bg-accent/8")}
      data-testid="event-row"
    >
      <div className="flex items-center gap-3 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`${open ? "Hide" : "Show"} details of ${eventLabel(event.event)} at ${formatDateTime(event.timestamp, { seconds: true })}`}
          onClick={() => setOpen(!open)}
          className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} />
        </button>
        <time
          dateTime={new Date(event.timestamp).toISOString()}
          title={formatDateTime(event.timestamp, { seconds: true })}
          className="w-[78px] shrink-0 text-[12px] text-muted-foreground tabular-nums"
        >
          {relativeTime(event.timestamp)}
        </time>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className={cn("truncate text-[13px] font-medium", TYPE_TONE[event.type])}>
            {eventLabel(event.event)}
          </span>
          {event.type === "page" || event.type === "screen" ? (
            <span className="truncate text-[12px] text-muted-foreground">
              {displayValue(event.properties.name ?? event.properties.path ?? "")}
            </span>
          ) : (
            <span className="hidden truncate text-[12px] text-muted-foreground md:inline">
              {propertyPreview(event)}
            </span>
          )}
        </span>
        {showPerson &&
          (onPerson ? (
            <button
              type="button"
              onClick={() => onPerson(event.distinctId)}
              className="max-w-[200px] truncate rounded px-1 font-mono text-[12px] text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              title={`Open ${event.distinctId}`}
            >
              {event.distinctId}
            </button>
          ) : (
            <Mono className="max-w-[200px] truncate text-[12px] text-muted-foreground">
              {event.distinctId}
            </Mono>
          ))}
        {event.groupId && <Badge className="hidden sm:inline-flex">{event.groupId}</Badge>}
      </div>
      {open && (
        <div
          id={panelId}
          className="grid gap-4 border-t border-border bg-muted/30 px-12 py-3 md:grid-cols-2"
        >
          <section>
            <h4 className="mb-1 text-[11.5px] font-semibold uppercase text-muted-foreground">
              {event.traits ? "Traits" : "Properties"}
            </h4>
            <KeyValueTable
              data={event.traits ?? event.properties}
              label={event.traits ? "Traits" : "Properties"}
            />
          </section>
          <section>
            <h4 className="mb-1 text-[11.5px] font-semibold uppercase text-muted-foreground">
              Event
            </h4>
            <KeyValueTable
              label="Event fields"
              data={{
                type: event.type,
                distinctId: event.distinctId,
                userId: event.userId,
                anonymousId: event.anonymousId,
                groupId: event.groupId,
                timestamp: new Date(event.timestamp).toISOString(),
                receivedAt: new Date(event.receivedAt).toISOString(),
                country: event.country,
                city: event.city,
                messageId: event.messageId,
                context: event.context,
              }}
            />
          </section>
        </div>
      )}
    </li>
  );
}

/** A list of events, newest first unless the caller orders it otherwise. */
export function EventList({
  events,
  label,
  onPerson,
  showPerson = true,
  freshIds,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  events: StoredEvent[];
  label: string;
  onPerson?: (distinctId: string) => void;
  showPerson?: boolean;
  /** Ids to highlight as just arrived (the live stream). */
  freshIds?: ReadonlySet<string>;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}): React.ReactElement {
  const sentinel = React.useRef<HTMLDivElement>(null);
  const loadRef = React.useRef(onLoadMore);
  loadRef.current = onLoadMore;

  React.useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadRef.current?.();
      },
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, events.length]);

  return (
    <div>
      <ul aria-label={label}>
        {events.map((e) => (
          <EventRow
            key={e.id}
            event={e}
            onPerson={onPerson}
            showPerson={showPerson}
            fresh={freshIds?.has(e.id)}
          />
        ))}
      </ul>
      {hasMore && (
        <div ref={sentinel} className="flex justify-center border-t border-border p-3">
          <Button variant="ghost" size="sm" loading={loadingMore} onClick={() => onLoadMore?.()}>
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}
