/**
 * The geo port (ADR 0006 §7). A {@link GeoLookup} turns the request and client IP into
 * `{ country, region, city }`; it runs before the IP is hashed or dropped. None by default.
 *
 * `headerGeo()` reads the headers edge platforms already attach (Cloudflare `cf-ipcountry`,
 * Vercel `x-vercel-ip-*`), so no IP database is needed. For self-hosting, wrap any lookup (e.g.
 * MaxMind) in a `GeoLookup` function.
 *
 * The signature `(request, ip)` and `headerGeo(names)` follow `@xtandard/links`
 * (`src/clicks/geo.ts`): differences — the request may be absent (in-process calls), a lookup may
 * return `null`, `GeoInfo` has only `country` / `region` / `city`, and `headerGeo()` without names
 * tries Cloudflare then Vercel.
 *
 * @module
 */

/** Where an event came from. Country is ISO 3166-1 alpha-2, uppercase. */
export interface GeoInfo {
  country?: string;
  region?: string;
  city?: string;
}

/** Resolve geo for a request / IP. May be async; errors are caught (the event keeps no geo). */
export type GeoLookup = (
  request: Request | undefined,
  ip: string | undefined,
) => GeoInfo | null | undefined | Promise<GeoInfo | null | undefined>;

/** Header names for {@link headerGeo}. */
export interface HeaderGeoOptions {
  country?: string;
  region?: string;
  city?: string;
}

const clean = (value: string | null | undefined): string | undefined => {
  if (!value) return undefined;
  const v = value.trim();
  if (!v || v === "XX" || v === "T1" || v.toLowerCase() === "unknown") return undefined;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

/** Cloudflare's geo headers (IP geolocation / managed transforms). */
export const CLOUDFLARE_GEO_HEADERS: HeaderGeoOptions = {
  country: "cf-ipcountry",
  region: "cf-region",
  city: "cf-ipcity",
};

/** Vercel's geo headers. */
export const VERCEL_GEO_HEADERS: HeaderGeoOptions = {
  country: "x-vercel-ip-country",
  region: "x-vercel-ip-country-region",
  city: "x-vercel-ip-city",
};

function readHeaders(request: Request, names: HeaderGeoOptions): GeoInfo {
  const h = request.headers;
  const read = (name?: string) => (name ? clean(h.get(name)) : undefined);
  const geo: GeoInfo = {};
  const country = read(names.country);
  if (country) geo.country = country.toUpperCase();
  const region = read(names.region);
  if (region) geo.region = region;
  const city = read(names.city);
  if (city) geo.city = city;
  return geo;
}

/**
 * Read geo from request headers. With `names`, those headers; without, Cloudflare's
 * (`cf-ipcountry`, `cf-region`, `cf-ipcity`) then Vercel's (`x-vercel-ip-country`,
 * `x-vercel-ip-country-region`, `x-vercel-ip-city`) — the first that yields a country wins.
 */
export function headerGeo(names?: HeaderGeoOptions): GeoLookup {
  const sets = names ? [names] : [CLOUDFLARE_GEO_HEADERS, VERCEL_GEO_HEADERS];
  return (request) => {
    if (!request) return null;
    let fallback: GeoInfo | null = null;
    for (const set of sets) {
      const geo = readHeaders(request, set);
      if (geo.country) return geo;
      if (!fallback && (geo.region || geo.city)) fallback = geo;
    }
    return fallback;
  };
}

/** Run a lookup safely: errors and malformed results become `null` fields. */
export async function lookupGeo(
  lookup: GeoLookup | undefined,
  request: Request | undefined,
  ip: string | undefined,
): Promise<{ country: string | null; region: string | null; city: string | null }> {
  const none = { country: null, region: null, city: null };
  if (!lookup) return none;
  try {
    const geo = await lookup(request, ip);
    if (!geo || typeof geo !== "object") return none;
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    const country = str(geo.country);
    return {
      country: country ? country.toUpperCase() : null,
      region: str(geo.region),
      city: str(geo.city),
    };
  } catch {
    return none;
  }
}
