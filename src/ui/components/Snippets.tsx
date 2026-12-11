/**
 * Install snippets for a write key (analytics.js, analytics-node, curl), and the empty state that
 * teaches: a project with no events shows how to send the first one.
 *
 * @module
 */

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Radio } from "lucide-react";
import { Segmented } from "@xtandard/kit/ui";
import { apiUrl, listKeys } from "../api.ts";
import { keys as qk } from "../lib/queries.ts";
import { useShell } from "../lib/shell.tsx";
import {
  analyticsJsSnippet,
  analyticsNodeSnippet,
  curlSnippet,
  ingestBase,
} from "../lib/snippets.ts";
import { CodeBlock } from "./CodeBlock.tsx";

type Flavor = "browser" | "node" | "curl";

/** The three snippets for `writeKey`, behind a switch. */
export function InstallSnippets({ writeKey }: { writeKey: string }): React.ReactElement {
  const [flavor, setFlavor] = React.useState<Flavor>("browser");
  const base = ingestBase(apiUrl(""));
  const code =
    flavor === "browser"
      ? analyticsJsSnippet(writeKey, base)
      : flavor === "node"
        ? analyticsNodeSnippet(writeKey, base)
        : curlSnippet(writeKey, base);
  const label =
    flavor === "browser"
      ? "analytics.js snippet"
      : flavor === "node"
        ? "analytics-node snippet"
        : "curl snippet";
  return (
    <div className="flex flex-col gap-2">
      <Segmented<Flavor>
        value={flavor}
        onValueChange={setFlavor}
        size="sm"
        options={[
          { value: "browser", label: "analytics.js" },
          { value: "node", label: "analytics-node" },
          { value: "curl", label: "HTTP" },
        ]}
      />
      <CodeBlock code={code} label={label} />
    </div>
  );
}

/** "No events yet": what to install, with the project's first active write key when readable. */
export function NoEventsYet({ what = "events" }: { what?: string }): React.ReactElement {
  const { project, can, viewer } = useShell();
  const canKeys = can("keys:read") && !viewer;
  const writeKeys = useQuery({
    queryKey: qk.keys(project),
    queryFn: () => listKeys(project),
    enabled: canKeys && !!project,
  });
  const key = writeKeys.data?.find((k) => !k.revokedAt)?.key ?? "YOUR_WRITE_KEY";
  if (viewer) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
        <Radio className="size-6 text-muted-foreground" aria-hidden />
        <p className="text-[14px] font-medium">No {what} yet</p>
        <p className="max-w-md text-[13px] text-muted-foreground">
          Data shows up here as soon as it is tracked.
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4 px-2 py-6" data-testid="no-events">
      <div className="flex items-start gap-3">
        <Radio className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
        <div>
          <p className="text-[14px] font-semibold">No {what} yet</p>
          <p className="max-w-2xl text-[13px] text-muted-foreground">
            Send events with any Segment SDK pointed at this panel. Identify users to merge their
            anonymous history, and call <code className="font-mono">group</code> to attribute them
            to accounts.
            {canKeys && key === "YOUR_WRITE_KEY" ? " Create a write key under Projects first." : ""}
          </p>
        </div>
      </div>
      <InstallSnippets writeKey={key} />
    </div>
  );
}
