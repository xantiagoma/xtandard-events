/**
 * Bot detection from the user agent (ADR 0006 §6): `@xtandard/kit/server/request-meta`'s, shared
 * with `@xtandard/links`. A built-in, zero-dependency pattern list in the spirit of `isbot`:
 * crawlers, link-preview unfurlers, uptime monitors, headless browsers and (strict mode only) HTTP
 * libraries.
 *
 * The ingest pipeline calls `isBot(ua, { strict: false })`: analytics traffic legitimately comes
 * from server SDKs and native apps, so a missing user agent, a non-browser one or an HTTP-library
 * one is **not** a bot there — only crawler / preview / monitor / headless patterns are.
 *
 * @module
 */

export {
  BOT_PATTERNS,
  HTTP_CLIENT_PATTERNS,
  isBot,
  isPreviewBot,
  PREVIEW_PATTERNS,
  type BotCheckOptions,
} from "@xtandard/kit/server/request-meta";
