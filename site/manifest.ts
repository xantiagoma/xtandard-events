// The site's information architecture: which repository Markdown becomes which page, and the
// sidebar tree (see `defineSiteManifest` in @xtandard/kit/site). scripts/sync.ts and
// astro.config.ts both read it, so a page and its sidebar entry cannot drift.
//
// The Markdown in the repository (README.md, docs/*.md) stays the single source of truth: it is
// what GitHub and npm render. A page is one of:
//   - a whole repository file (`src`);
//   - some H2 sections of one (`src` + `sections`, optionally `intro` for the text above the first
//     H2) — how README.md is split into several pages;
//   - a page written for the site only (`site`, relative to site/content/).
// A page marked `pending: true` is a guide that hasn't landed yet: while its `src` is missing the
// page and its sidebar entry are left out and links to it point at GitHub.
// The origin and base come from SITE_ORIGIN / SITE_BASE when pages.yml sets them.
import { fileURLToPath } from "node:url";
import { defineSiteManifest } from "@xtandard/kit/site";

const adrs: [file: string, label: string][] = [
  ["0001-single-package-subpath-exports.md", "0001 · Subpath exports"],
  ["0002-where-state-lives.md", "0002 · Where state lives"],
  ["0003-event-store-port.md", "0003 · The event-store port"],
  ["0004-identity.md", "0004 · Identity"],
  ["0005-reports.md", "0005 · Reports"],
  ["0006-segment-ingest.md", "0006 · Segment-compatible ingest"],
  ["0007-http-api.md", "0007 · HTTP API"],
  ["0008-widget-viewer-tokens.md", "0008 · Widget & viewer tokens"],
  ["0009-ui-and-react.md", "0009 · Admin panel & React"],
  ["0010-ecosystem.md", "0010 · Ecosystem bridges"],
  ["0011-tracking-plan.md", "0011 · Tracking plan"],
  ["0012-non-goals.md", "0012 · Non-goals"],
  ["0013-store-matrix.md", "0013 · Store matrix"],
  ["0014-time-zones.md", "0014 · Time zones"],
  ["0015-multi-writer-identity.md", "0015 · Multi-writer identity"],
  ["0016-cohorts-paths-unordered-funnels.md", "0016 · Cohorts, paths, unordered funnels"],
];

export const manifest = defineSiteManifest({
  repoRoot: fileURLToPath(new URL("../", import.meta.url)),
  repoSlug: "xantiagoma/xtandard-events",
  packageName: "@xtandard/events",
  // The root import's module name: `@xtandard/events` is documented at /api/events/.
  rootModule: "events",
  base: "/xtandard-events",
  home: { slug: "", site: "index.mdx" },
  sidebar: [
    {
      label: "Start here",
      items: [
        { slug: "getting-started", src: "docs/GETTING_STARTED.md", label: "Getting started" },
        {
          slug: "guides/why",
          src: "README.md",
          sections: ["Why another analytics tool?"],
          title: "Why @xtandard/events",
          label: "Why",
        },
        {
          slug: "guides/quickstart",
          src: "README.md",
          sections: ["Quick start", "Reports", "Identity"],
          title: "Quick start",
          label: "Quick start",
        },
        {
          slug: "guides/features",
          src: "README.md",
          sections: ["Features"],
          title: "Features",
          label: "Features",
        },
        {
          slug: "guides/subpath-exports",
          src: "README.md",
          sections: ["Subpath exports"],
          title: "Subpath exports",
          label: "Subpath exports",
        },
      ],
    },
    {
      label: "Concepts",
      items: [
        { slug: "concepts/architecture", src: "docs/ARCHITECTURE.md", label: "Architecture" },
        { slug: "concepts/ingest", src: "docs/INGEST.md", label: "Ingest" },
        { slug: "concepts/identity", src: "docs/IDENTITY.md", label: "Identity" },
        { slug: "concepts/reports", src: "docs/REPORTS.md", label: "Reports" },
        { slug: "concepts/tracking-plan", src: "docs/TRACKING_PLAN.md", label: "Tracking plan" },
        { slug: "concepts/hooks", src: "docs/HOOKS.md", label: "Hooks & events" },
      ],
    },
    {
      label: "Data",
      items: [
        { slug: "data/stores", src: "docs/STORE.md", label: "Event stores" },
        { slug: "data/export", src: "docs/EXPORT.md", label: "Export & SQL access" },
        { slug: "data/storage", src: "docs/STORAGE.md", label: "Config storage" },
      ],
    },
    {
      label: "UI & API",
      items: [
        { slug: "ui/admin", src: "docs/UI.md", label: "Admin UI" },
        { slug: "ui/widget", src: "docs/WIDGET.md", label: "Widget" },
        { slug: "ui/react", src: "docs/REACT.md", label: "React" },
        { slug: "reference/http-api", src: "docs/HTTP_API.md", label: "HTTP API" },
        { slug: "reference/adapters", src: "docs/ADAPTERS.md", label: "Adapters" },
        {
          slug: "security/authorization",
          src: "docs/AUTHORIZATION.md",
          label: "Authorization",
        },
      ],
    },
    {
      label: "Integrations",
      items: [
        {
          slug: "integrations/ecosystem",
          src: "docs/ECOSYSTEM.md",
          label: "Audit, webhooks & flags",
        },
      ],
    },
    {
      label: "Operations",
      items: [
        { slug: "operations/cli", src: "docs/CLI.md", label: "CLI" },
        {
          slug: "operations/deployment",
          src: "docs/DEPLOYMENT.md",
          label: "Deployment",
        },
        { slug: "operations/testing", src: "docs/TESTING.md", label: "Testing" },
      ],
    },
    // starlight-typedoc's "API reference" group is inserted here by astro.config.ts.
    {
      label: "Project",
      items: [
        {
          slug: "project/ecosystem",
          src: "README.md",
          sections: ["The xtandard ecosystem"],
          title: "The xtandard ecosystem",
          label: "xtandard ecosystem",
        },
        { slug: "project/changelog", src: "CHANGELOG.md", label: "Changelog" },
        {
          slug: "project/research",
          src: "docs/research/landscape.md",
          label: "Landscape research",
        },
        { slug: "project/brand", src: "docs/BRAND.md", label: "Brand" },
        {
          label: "Architecture decisions",
          collapsed: true,
          items: [
            { slug: "project/adr", src: "docs/ADR/README.md", label: "Index" },
            ...adrs.map(([file, label]) => ({
              slug: `project/adr/${file.slice(0, 4)}`,
              src: `docs/ADR/${file}`,
              label,
            })),
          ],
        },
        { slug: "project/releases", src: "docs/RELEASES.md", label: "Releases", internal: true },
        { label: "npm", link: "https://www.npmjs.com/package/@xtandard/events" },
      ],
    },
  ],
});
