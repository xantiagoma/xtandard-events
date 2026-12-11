/**
 * Bot detection from the user agent (ADR 0006 §6). A built-in, zero-dependency pattern list in
 * the spirit of `isbot`: crawlers, link-preview unfurlers, uptime monitors, headless browsers and
 * (strict mode only) HTTP libraries.
 *
 * `isPreviewBot(ua)` and `isBot(ua)` have the signatures and semantics of `@xtandard/links`
 * (`src/clicks/bots.ts`), so both can move to a kit `request-meta` subpath mechanically. The
 * ingest pipeline calls `isBot(ua, { strict: false })`: analytics traffic legitimately comes from
 * server SDKs and native apps, so a missing user agent, a non-browser one or an HTTP-library one
 * is **not** a bot there — only crawler / preview / monitor / headless patterns are.
 *
 * @module
 */

/** Unfurlers that fetch a link to render a preview card. */
export const PREVIEW_PATTERNS: readonly string[] = [
  "facebookexternalhit",
  "facebookcatalog",
  "meta-externalagent",
  "twitterbot",
  "slackbot",
  "slack-imgproxy",
  "linkedinbot",
  "discordbot",
  "whatsapp",
  "telegrambot",
  "skypeuripreview",
  "microsoftpreview",
  "pinterestbot",
  "redditbot",
  "embedly",
  "iframely",
  "vkshare",
  "mastodon",
  "bluesky",
  "cardyb",
  "applebot",
  "google-pagerenderer",
  "snapchat",
  "line-poker",
  "kakaotalk-scrap",
  "viber",
  "mattermost",
];

/** Crawlers, monitors, headless browsers and scanners. Substrings, case-insensitive. */
export const BOT_PATTERNS: readonly string[] = [
  "bot",
  "crawl",
  "spider",
  "slurp",
  "scrap",
  "preview",
  "monitor",
  "uptime",
  "pingdom",
  "statuscake",
  "headless",
  "phantomjs",
  "puppeteer",
  "playwright",
  "selenium",
  "lighthouse",
  "pagespeed",
  "gtmetrix",
  "feed",
  "rss",
  "archive.org",
  "ia_archiver",
  "google-read-aloud",
  "googleother",
  "google-inspectiontool",
  "mediapartners-google",
  "adsbot",
  "bingpreview",
  "yandex",
  "baiduspider",
  "duckduckgo",
  "petalbot",
  "semrush",
  "ahrefs",
  "mj12bot",
  "dotbot",
  "dataforseo",
  "gptbot",
  "chatgpt-user",
  "oai-searchbot",
  "claudebot",
  "claude-web",
  "anthropic-ai",
  "perplexity",
  "ccbot",
  "bytespider",
  "amazonbot",
  "cohere-ai",
  "diffbot",
  "scanner",
  "nuclei",
  "zgrab",
  "masscan",
  "nmap",
  "check_http",
  "cloudflare-",
  "vercel-",
  "prerender",
];

/**
 * HTTP libraries and API clients: bots for link clicks (strict mode), but legitimate senders of
 * analytics (server SDKs, scripts), so the lenient ingest check ignores them.
 */
export const HTTP_CLIENT_PATTERNS: readonly string[] = [
  "fetch",
  "curl/",
  "wget/",
  "httpie",
  "python-requests",
  "python-urllib",
  "aiohttp",
  "httpx",
  "go-http-client",
  "java/",
  "okhttp",
  "apache-httpclient",
  "node-fetch",
  "undici",
  "axios/",
  "got (",
  "libwww-perl",
  "ruby",
  "php/",
  "guzzlehttp",
  "postmanruntime",
  "insomnia",
  "dart:io",
];

/** Options for {@link isBot}. */
export interface BotCheckOptions {
  /**
   * `true` (default, the `@xtandard/links` semantics): a missing or too-short user agent, a
   * non-browser one (no `Mozilla/`, `Opera/`, `Dalvik/`) and HTTP libraries are bots too.
   * `false` (what ingest uses): only the preview and bot patterns match.
   */
  strict?: boolean;
  /** Extra patterns (substrings, case-insensitive, or regexes) that also mark a bot. */
  patterns?: readonly (string | RegExp)[];
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const toRegex = (list: readonly string[]): RegExp => new RegExp(list.map(escape).join("|"), "i");

const PREVIEW_RE = toRegex(PREVIEW_PATTERNS);
const BOT_RE = toRegex(BOT_PATTERNS);
const HTTP_RE = toRegex(HTTP_CLIENT_PATTERNS);

/** True when the user agent belongs to a link-preview unfurler (Slack, X, iMessage, …). */
export function isPreviewBot(userAgent: string | null | undefined): boolean {
  if (!userAgent) return false;
  return PREVIEW_RE.test(userAgent);
}

function matchesExtra(userAgent: string, patterns: readonly (string | RegExp)[]): boolean {
  const lower = userAgent.toLowerCase();
  return patterns.some((p) =>
    typeof p === "string" ? p !== "" && lower.includes(p.toLowerCase()) : p.test(userAgent),
  );
}

/**
 * True when the user agent looks automated. By default (strict) this is exactly `@xtandard/links`'
 * `isBot`: crawlers, unfurlers, monitors, headless browsers, HTTP libraries — or a missing / non-
 * browser user agent. `{ strict: false }` keeps only the crawler / preview / monitor patterns.
 */
export function isBot(
  userAgent: string | null | undefined,
  options: BotCheckOptions = {},
): boolean {
  const strict = options.strict ?? true;
  if (!userAgent || userAgent.trim().length < 5) return strict;
  if (options.patterns?.length && matchesExtra(userAgent, options.patterns)) return true;
  if (PREVIEW_RE.test(userAgent)) return true;
  if (BOT_RE.test(userAgent)) return true;
  if (!strict) return false;
  if (HTTP_RE.test(userAgent)) return true;
  return !/mozilla\/|opera\/|dalvik\//i.test(userAgent);
}
