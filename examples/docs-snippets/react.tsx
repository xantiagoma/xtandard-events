// README "React".
import type { TrendsLine } from "@xtandard/events";
import { EventsProvider, useCohorts, usePaths, useTrends } from "@xtandard/events/react";

declare function Spinner(): React.ReactElement;
declare function MyChart(props: { lines: TrendsLine[] }): React.ReactElement;

function SignupsChart() {
  const { data, loading } = useTrends({
    from: "2026-12-01",
    to: "2026-12-15",
    interval: "day",
    series: [{ event: "Signed Up", math: "total" }],
  });
  return loading ? <Spinner /> : <MyChart lines={data!.lines} />;
}

// docs/REACT.md: paths and cohorts (ADR 0016)
function AfterSignup() {
  const cohorts = useCohorts();
  const buyers = cohorts.data?.find((c) => c.name === "Repeat buyers");
  const { data } = usePaths({
    from: "2026-12-01",
    to: "2026-12-15",
    start: "Signed Up",
    steps: 3,
    ...(buyers ? { cohort: buyers.id } : {}),
  });
  return (
    <ul>
      {data?.links.map((l) => (
        <li key={`${l.step}:${l.from}:${l.to}`}>
          {l.from} → {l.to}: {l.count}
        </li>
      ))}
    </ul>
  );
}

export const app = (
  <EventsProvider apiBaseUrl="/events" project="default">
    <SignupsChart />
    <AfterSignup />
  </EventsProvider>
);
