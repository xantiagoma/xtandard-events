import { describe, expectTypeOf, it } from "vitest";
import {
  EventsRequestError,
  useEventNames,
  useFunnel,
  usePerson,
  useTimeline,
  useTrends,
  type EventsProviderProps,
  type ResourceState,
  type TimelineState,
} from "../src/react/index.tsx";
import type { EventNameStat, FunnelResult, TrendsResult } from "../src/store/contract.ts";
import type { Person } from "../src/schema.ts";

describe("@xtandard/events/react types", () => {
  it("hooks return typed resource states", () => {
    expectTypeOf(useTrends).returns.toEqualTypeOf<ResourceState<TrendsResult>>();
    expectTypeOf(useFunnel).returns.toEqualTypeOf<ResourceState<FunnelResult>>();
    expectTypeOf(usePerson).returns.toEqualTypeOf<ResourceState<Person>>();
    expectTypeOf(useEventNames).returns.toEqualTypeOf<ResourceState<EventNameStat[]>>();
    expectTypeOf(useTimeline).returns.toEqualTypeOf<TimelineState>();
    expectTypeOf<ResourceState<TrendsResult>["data"]>().toEqualTypeOf<TrendsResult | undefined>();
  });

  it("queries are the contract's, project optional", () => {
    expectTypeOf(useTrends).parameter(0).toHaveProperty("series");
    expectTypeOf(useTrends)
      .parameter(0)
      .toHaveProperty("timeZone")
      .toEqualTypeOf<string | undefined>();
    expectTypeOf(useTrends)
      .parameter(0)
      .toHaveProperty("project")
      .toEqualTypeOf<string | undefined>();
    // @ts-expect-error — `math` must be total | uniques | sum
    useTrends({ from: 0, to: 1, interval: "day", series: [{ event: "x", math: "avg" }] });
    // @ts-expect-error — interval is day | week
    useTrends({ from: 0, to: 1, interval: "hour", series: [] });
  });

  it("a timeline targets a person, an account or a distinct id", () => {
    useTimeline({ personId: "p" });
    useTimeline({ groupId: "g", limit: 10 });
    // @ts-expect-error — needs a target
    useTimeline({ limit: 10 });
  });

  it("provider props", () => {
    expectTypeOf<EventsProviderProps>().toHaveProperty("apiBaseUrl").toEqualTypeOf<string>();
    expectTypeOf<EventsProviderProps["token"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<EventsRequestError["status"]>().toEqualTypeOf<number>();
  });
});
