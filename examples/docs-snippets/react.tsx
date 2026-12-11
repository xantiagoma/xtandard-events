// README "React".
import type { TrendsLine } from "@xtandard/events";
import { EventsProvider, useTrends } from "@xtandard/events/react";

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

export const app = (
  <EventsProvider apiBaseUrl="/events" project="default">
    <SignupsChart />
  </EventsProvider>
);
