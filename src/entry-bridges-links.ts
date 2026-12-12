/**
 * Links bridge (ADR 0010): `linksAnalyticsSink(events, { project })` is an `@xtandard/links`
 * `AnalyticsSink` backed by the event store — clicks, leads and sales become `Link Clicked` /
 * `Lead` / `Sale` events, and links' analytics queries are answered by trends and event lists —
 * structural types, no runtime dependency.
 *
 * @module bridges/links
 */
export {
  fromLinksStoredEvent,
  LINKS_DIMENSION_FIELDS,
  LINKS_EVENT_NAMES,
  linksAnalyticsSink,
  linksEventProperties,
} from "./bridges/links.ts";
export type {
  LinksDeviceType,
  LinksJsonObject,
  LinksJsonValue,
  LinksAnalyticsEventLike,
  LinksAnalyticsQueryLike,
  LinksAnalyticsResultLike,
  LinksAnalyticsSinkLike,
  LinksAnalyticsSinkOptions,
  LinksCapabilitiesLike,
  LinksClickLike,
  LinksDimension,
  LinksEventsQueryLike,
  LinksEventsTarget,
  LinksLeadLike,
  LinksMetricsLike,
  LinksSaleLike,
  LinksUtmLike,
} from "./bridges/links.ts";
