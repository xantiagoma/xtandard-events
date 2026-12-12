import React from "react";
import { Route, Router, Switch, useSearchParams } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { useQuery } from "@tanstack/react-query";
import { Eye } from "lucide-react";
import {
  BrandMark,
  ConfigError,
  Dropdown,
  EmptyCard,
  Page,
  readConfigGlobal,
  ShellFrame,
  useShellConfig,
  useShellNav,
  type ShellAppProps,
} from "@xtandard/kit/ui";
import type { PanelAction, PanelConfig } from "./types.ts";
import { getApiToken, getConfig, listProjects } from "./api.ts";
import { keys } from "./lib/queries.ts";
import { canPerform, DEFAULT_CAPS, ShellContext, type Shell } from "./lib/shell.tsx";
import { InsightsView } from "./views/InsightsView.tsx";
import { FunnelsView } from "./views/FunnelsView.tsx";
import { RetentionView } from "./views/RetentionView.tsx";
import { PeopleView } from "./views/PeopleView.tsx";
import { PersonView } from "./views/PersonView.tsx";
import { AccountsView } from "./views/AccountsView.tsx";
import { AccountView } from "./views/AccountView.tsx";
import { LiveView } from "./views/LiveView.tsx";
import { ExperimentsView } from "./views/ExperimentsView.tsx";
import { PathsView } from "./views/PathsView.tsx";
import { CohortsView } from "./views/CohortsView.tsx";
import { ProjectsView } from "./views/ProjectsView.tsx";
import symbol from "./brand/symbol.svg?raw";
import symbolLight from "./brand/symbol-light.svg?raw";

interface NavTab {
  path: string;
  label: string;
  match: (loc: string) => boolean;
  /** Hidden unless the caller may run it. */
  requires: PanelAction;
  /** Shown in the viewer (widget) chrome. */
  viewer: boolean;
  /** The store capability the view needs. */
  capability?: "trends" | "funnels" | "retention" | "timelines" | "paths" | "cohorts";
}

// Insights is the index. People / accounts detail pages live under their list paths.
const NAV_TABS: NavTab[] = [
  {
    path: "/",
    label: "Insights",
    match: (l) => l === "/" || l.startsWith("/insights"),
    requires: "events:read",
    viewer: true,
    capability: "trends",
  },
  {
    path: "/funnels",
    label: "Funnels",
    match: (l) => l.startsWith("/funnels"),
    requires: "events:read",
    viewer: true,
    capability: "funnels",
  },
  {
    path: "/retention",
    label: "Retention",
    match: (l) => l.startsWith("/retention"),
    requires: "events:read",
    viewer: true,
    capability: "retention",
  },
  {
    path: "/paths",
    label: "Paths",
    match: (l) => l.startsWith("/paths"),
    requires: "events:read",
    viewer: true,
    capability: "paths",
  },
  {
    path: "/cohorts",
    label: "Cohorts",
    match: (l) => l.startsWith("/cohorts"),
    requires: "events:read",
    viewer: false,
    capability: "cohorts",
  },
  {
    path: "/experiments",
    label: "Experiments",
    match: (l) => l.startsWith("/experiments"),
    requires: "events:read",
    viewer: true,
    capability: "funnels",
  },
  {
    path: "/people",
    label: "People",
    match: (l) => l.startsWith("/people"),
    requires: "persons:read",
    viewer: false,
  },
  {
    path: "/accounts",
    label: "Accounts",
    match: (l) => l.startsWith("/accounts"),
    requires: "persons:read",
    viewer: false,
  },
  {
    path: "/live",
    label: "Live",
    match: (l) => l.startsWith("/live"),
    requires: "events:read",
    viewer: true,
  },
  {
    path: "/projects",
    label: "Projects",
    match: (l) => l.startsWith("/projects"),
    requires: "projects:read",
    viewer: false,
  },
];

/**
 * The admin panel, wrapped in a wouter {@link Router}. `locationHook` + `base` make routing
 * pluggable: the bundled SPA uses browser history (clean paths, served by the handler's SPA
 * catch-all), while the embed defaults to hash routing so it never touches the host app's router.
 * `forcePortal` (the `EventsWidget` embed) renders the viewer chrome from the first render.
 */
export function App({
  locationHook,
  searchHook,
  base = "",
  logoUrl,
  showThemeToggle,
  forcePortal,
}: ShellAppProps): React.ReactElement {
  return (
    <Router hook={locationHook ?? useHashLocation} searchHook={searchHook} base={base}>
      <AppShell logoUrl={logoUrl} showThemeToggle={showThemeToggle} forcePortal={forcePortal} />
    </Router>
  );
}

function AppShell({
  logoUrl,
  showThemeToggle,
  forcePortal,
}: {
  logoUrl?: string;
  showThemeToggle?: boolean;
  forcePortal?: boolean;
}) {
  const shell = useShellConfig<PanelConfig>({
    getConfig,
    bootstrap: readConfigGlobal<PanelConfig>("__EVENTS_CONFIG__"),
    token: getApiToken(),
    forcePortal,
    isPortal: (c) => !!c.viewer,
  });
  const config = shell.config as PanelConfig;
  const viewer = config.viewer ?? null;
  const portal = shell.portal;
  const { readonly } = shell;
  const go = useShellNav({ stickyParams: ["project"] });
  const [params] = useSearchParams();
  const can = (action: PanelAction) =>
    canPerform({ ...config, viewer: portal ? (viewer ?? { project: "" }) : null }, action);
  const capabilities = { ...DEFAULT_CAPS, ...config.capabilities };

  // Admins see the live project list (it changes when they create one); everyone else /config's.
  const projectsQuery = useQuery({
    queryKey: keys.projects,
    queryFn: listProjects,
    enabled: shell.adminReady && config.authenticated !== false && can("projects:read"),
    staleTime: 30_000,
  });
  const projects =
    projectsQuery.data?.map((p) => ({ id: p.id, name: p.name })) ?? config.projects ?? [];
  const project = viewer?.project ?? params.get("project") ?? projects[0]?.id ?? "";

  const tabs = NAV_TABS.filter(
    (t) =>
      can(t.requires) &&
      (!portal || t.viewer) &&
      (!t.capability || capabilities[t.capability] !== false),
  ).map(({ path, label, match }) => ({ path, label, match }));

  const ctx: Shell = {
    config,
    project,
    viewer: portal ? viewer : null,
    readonly,
    capabilities,
    can,
    go,
  };

  const switcher = portal ? (
    viewer ? (
      <span
        className="flex items-center gap-1.5 truncate text-[13px] text-muted-foreground"
        data-testid="viewer-scope"
      >
        <Eye className="size-3.5" aria-hidden />
        <span className="font-mono">{viewer.project}</span>
        {viewer.group ? <span className="font-mono">/ {viewer.group}</span> : null}
      </span>
    ) : null
  ) : projects.length > 0 ? (
    <Dropdown
      value={project}
      onValueChange={(id) => go("/", { project: id })}
      options={[
        ...projects.map((p) => ({ value: p.id, label: p.name || p.id, description: p.id })),
        ...(projects.some((p) => p.id === project) || !project
          ? []
          : [{ value: project, label: project }]),
      ]}
      aria-label="Project"
      className="min-w-[160px]"
    />
  ) : null;

  const principal =
    !portal && config.principal ? (
      <span
        className={`hidden truncate text-[13px] text-muted-foreground sm:inline ${config.principal.name ? "" : "font-mono"}`}
        title={config.principal.id}
      >
        {config.principal.name ?? config.principal.id}
      </span>
    ) : null;

  const content = !shell.ready ? null : config.authenticated === false ? (
    <Page>
      <EmptyCard className="mt-6">
        Sign in to see analytics: this panel needs an authenticated principal.
      </EmptyCard>
    </Page>
  ) : !project && !portal ? (
    can("projects:read") ? (
      <ProjectsView />
    ) : (
      <Page>
        <EmptyCard className="mt-6">No project is visible to you yet.</EmptyCard>
      </Page>
    )
  ) : (
    <Switch>
      <Route path="/funnels">
        <FunnelsView />
      </Route>
      <Route path="/retention">
        <RetentionView />
      </Route>
      {capabilities.paths === true && (
        <Route path="/paths">
          <PathsView />
        </Route>
      )}
      {!portal && capabilities.cohorts === true && (
        <Route path="/cohorts">
          <CohortsView />
        </Route>
      )}
      <Route path="/experiments">
        <ExperimentsView />
      </Route>
      <Route path="/live">
        <LiveView />
      </Route>
      {!portal && can("persons:read") && (
        <Route path="/people/:id">{(p) => <PersonView id={decodeURIComponent(p.id)} />}</Route>
      )}
      {!portal && can("persons:read") && (
        <Route path="/people">
          <PeopleView />
        </Route>
      )}
      {!portal && can("persons:read") && (
        <Route path="/accounts/:id">{(p) => <AccountView id={decodeURIComponent(p.id)} />}</Route>
      )}
      {!portal && can("persons:read") && (
        <Route path="/accounts">
          <AccountsView />
        </Route>
      )}
      {!portal && can("projects:read") && (
        <Route path="/projects">
          <ProjectsView />
        </Route>
      )}
      <Route>
        <InsightsView />
      </Route>
    </Switch>
  );

  return (
    <ShellContext.Provider value={ctx}>
      <ShellFrame
        title={config.title || "Events"}
        logoUrl={logoUrl ?? config.logoUrl}
        brandMark={<BrandMark light={symbolLight} dark={symbol} className="h-6 w-auto" />}
        onBrandClick={() => go("/")}
        switcher={switcher}
        headerExtra={principal}
        readonly={readonly}
        portal={portal}
        portalLabel="Viewer"
        showThemeToggle={showThemeToggle}
        tabs={tabs}
        onNavigate={(path) => go(path)}
        fallback={shell.failed ? <ConfigError /> : null}
      >
        {shell.loading ? null : content}
      </ShellFrame>
    </ShellContext.Provider>
  );
}
