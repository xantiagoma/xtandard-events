/**
 * Report state in the URL: a view keeps its whole builder state as JSON in one query parameter
 * (`?q=…`), so a chart is a shareable link and survives reloads. Other parameters (the sticky
 * `project`) are kept. Works with every router the shell and the embed use (browser, hash, memory).
 *
 * @module
 */

import * as React from "react";
import { useLocation, useSearchParams } from "wouter";

/** Decode a JSON parameter; `undefined` when absent or malformed. */
export function decodeParam(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * `[state, setState]` backed by the query parameter `key`. `normalize` turns whatever the URL
 * holds (possibly hand-edited) into a valid state. Updates replace the history entry.
 */
export function useUrlState<T>(
  key: string,
  normalize: (raw: unknown) => T,
): [T, (next: T | ((prev: T) => T)) => void] {
  const [location, navigate] = useLocation();
  const [params] = useSearchParams();
  const raw = params.get(key);
  // Memoized on the raw string so the state is referentially stable between renders.
  const state = React.useMemo(() => normalize(decodeParam(raw)), [raw]);

  const ref = React.useRef({ state, params, location });
  ref.current = { state, params, location };

  const setState = React.useCallback(
    (next: T | ((prev: T) => T)) => {
      const cur = ref.current;
      const value = typeof next === "function" ? (next as (prev: T) => T)(cur.state) : next;
      const search = new URLSearchParams(cur.params);
      search.set(key, JSON.stringify(value));
      navigate(`${cur.location}?${search.toString()}`, { replace: true });
    },
    [key, navigate],
  );
  return [state, setState];
}
