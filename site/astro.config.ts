// The documentation site, built with @xtandard/kit/site: Starlight over the repository's Markdown
// (scripts/sync.ts copies it into src/content/docs/ first), the header lockups, favicons and social
// card from docs/assets/, a TypeDoc API reference with one module per `exports` entry, Mermaid
// diagrams and the links validator (a broken internal link fails the build). manifest.ts holds the
// information architecture. `bun run build` writes dist/ here; .github/workflows/pages.yml
// publishes it.
import { defineXtandardSite } from "@xtandard/kit/site";
import { manifest } from "./manifest.ts";

export default await defineXtandardSite({
  manifest,
  description:
    "Embeddable event tracking and product analytics for TypeScript: a Segment-compatible ingest API, identity resolution for users and accounts, trends, funnels, retention and timelines on your own Postgres or SQLite, an admin panel and a per-tenant widget.",
  // The README tagline, used as the social card's alt text.
  tagline: "Event tracking and product analytics for TypeScript apps — as a library",
  // Symbols several entry points export are documented under the first owner TypeDoc meets: the
  // root owns the data model, the store port, errors and hooks; the rest follow alphabetically.
  apiOwners: ["src/index.ts"],
  devPort: 4327,
});
