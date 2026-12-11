/**
 * A key/value table for a JSON object (traits, properties, context): nested objects are shown as
 * indented dot paths, values in the mono face.
 *
 * @module
 */

import * as React from "react";
import { Mono } from "@xtandard/kit/ui";
import { displayValue } from "../lib/format.ts";

/** Flatten an object to `[path, value]` rows (arrays stay whole), up to `depth` levels. */
export function flattenObject(
  obj: Record<string, unknown>,
  depth = 3,
  prefix = "",
): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && depth > 1 && Object.keys(v).length > 0) {
      out.push(...flattenObject(v as Record<string, unknown>, depth - 1, path));
    } else out.push([path, v]);
  }
  return out;
}

/** A two-column table of an object's (flattened) entries. */
export function KeyValueTable({
  data,
  label,
  empty = "None",
}: {
  data: Record<string, unknown> | null | undefined;
  label: string;
  empty?: string;
}): React.ReactElement {
  const rows = data ? flattenObject(data) : [];
  if (rows.length === 0) return <p className="text-[13px] text-muted-foreground">{empty}</p>;
  return (
    <table className="w-full text-[13px]" aria-label={label}>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k} className="border-b border-border last:border-0">
            <th
              scope="row"
              className="w-[38%] py-1.5 pr-3 text-left align-top font-medium text-muted-foreground"
            >
              <Mono className="text-[12px]">{k}</Mono>
            </th>
            <td className="break-all py-1.5 align-top">
              <Mono className="text-[12px]">{displayValue(v)}</Mono>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
