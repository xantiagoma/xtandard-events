/**
 * The geo port (ADR 0006 §7), over `@xtandard/kit/server/request-meta` (shared with
 * `@xtandard/links`). A {@link GeoLookup} turns the request and client IP into a `GeoInfo`; it runs
 * before the IP is hashed or dropped. None by default.
 *
 * `headerGeo()` reads the headers edge platforms already attach (Cloudflare `cf-ipcountry`,
 * Vercel `x-vercel-ip-*`), so no IP database is needed. For self-hosting, wrap any lookup (e.g.
 * MaxMind) in a `GeoLookup` function. Events store only `country`, `region` and `city`.
 *
 * @module
 */

import { lookupGeo as kitLookupGeo, type GeoLookup } from "@xtandard/kit/server/request-meta";

export {
  CLOUDFLARE_GEO_HEADERS,
  headerGeo,
  VERCEL_GEO_HEADERS,
  type GeoInfo,
  type GeoLookup,
  type HeaderGeoOptions,
} from "@xtandard/kit/server/request-meta";

/** Run a lookup safely: errors and malformed results become `null` fields. */
export async function lookupGeo(
  lookup: GeoLookup | undefined,
  request: Request | undefined,
  ip: string | undefined,
): Promise<{ country: string | null; region: string | null; city: string | null }> {
  const geo = await kitLookupGeo(lookup, request, ip);
  return { country: geo.country ?? null, region: geo.region ?? null, city: geo.city ?? null };
}
