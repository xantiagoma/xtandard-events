/**
 * A copyable code block (install snippets, tokens).
 *
 * @module
 */

import * as React from "react";
import { cn, CopyButton } from "@xtandard/kit/ui";

/** Monospace code with a copy button in the corner. */
export function CodeBlock({
  code,
  label,
  className,
}: {
  code: string;
  /** Accessible name of the block and its copy button ("analytics.js snippet"). */
  label: string;
  className?: string;
}): React.ReactElement {
  return (
    <figure className={cn("relative min-w-0", className)} aria-label={label}>
      <pre className="overflow-x-auto rounded-lg border border-border bg-muted/60 p-3 pr-11 font-mono text-[12px] leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
      <CopyButton
        text={code}
        label={`Copy ${label}`}
        className="absolute right-2 top-2"
        toastMessage="Copied"
      />
    </figure>
  );
}
