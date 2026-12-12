/**
 * Projects & write keys: the projects list (create), the selected project's settings (rename, IP
 * and bot handling, delete), its write keys (create, copy, revoke), install snippets, viewer-token
 * minting for the widget, and the NDJSON export. Every write is gated on its action and hidden on
 * a readonly panel; static projects (declared in code) are read-only.
 *
 * @module
 */

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, KeyRound, Plus, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  Dropdown,
  EmptyCard,
  formatDate,
  LoadingRow,
  ModalDialog,
  Mono,
  Page,
  PageHeader,
  SectionCard,
  TextInput,
  useToast,
} from "@xtandard/kit/ui";
import {
  apiUrl,
  createKey,
  createProject,
  createViewerToken,
  deleteProject,
  downloadBlob,
  exportEvents,
  listKeys,
  listProjects,
  revokeKey,
  updateProject,
} from "../api.ts";
import type {
  BotMode,
  ClientGroupsMode,
  IpMode,
  Project,
  ViewerTokenResult,
  WriteKey,
} from "../types.ts";
import { errorMessage } from "../types.ts";
import { CodeBlock } from "../components/CodeBlock.tsx";
import { DateRangePicker, Field, TimeZonePicker } from "../components/fields.tsx";
import { InstallSnippets } from "../components/Snippets.tsx";
import { keys, useWrite } from "../lib/queries.ts";
import { rangeBounds, type DateRange } from "../lib/range.ts";
import { useShell } from "../lib/shell.tsx";
import { ingestBase } from "../lib/snippets.ts";

const IP_MODES: { value: IpMode; label: string; description: string }[] = [
  { value: "hash", label: "Hash", description: "salted daily hash (default)" },
  { value: "drop", label: "Drop", description: "never stored" },
  { value: "keep", label: "Keep", description: "raw IP stored" },
];
const BOT_MODES: { value: BotMode; label: string; description: string }[] = [
  { value: "drop", label: "Drop", description: "bots never stored (default)" },
  { value: "keep", label: "Keep", description: "stored, excluded from reports" },
];
const CLIENT_GROUPS: { value: ClientGroupsMode; label: string; description: string }[] = [
  { value: "trust", label: "Trust", description: "write keys may set accounts (default)" },
  { value: "ignore", label: "Ignore", description: "only server-side calls set accounts" },
];
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export function ProjectsView(): React.ReactElement {
  const { project, can, go } = useShell();
  const projects = useQuery({ queryKey: keys.projects, queryFn: listProjects });
  const [creating, setCreating] = React.useState(false);
  const current = projects.data?.find((p) => p.id === project) ?? null;

  return (
    <Page wide>
      <PageHeader
        title="Projects"
        description="Each project is one source of events with its own write keys."
        actions={
          can("projects:write") ? (
            <Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>
              New project
            </Button>
          ) : null
        }
      />
      <div className="flex flex-col gap-4">
        <SectionCard title="All projects" flush>
          {projects.isPending ? (
            <LoadingRow label="Loading projects…" />
          ) : projects.isError ? (
            <p className="p-4 text-[13px] text-destructive">{errorMessage(projects.error)}</p>
          ) : projects.data.length === 0 ? (
            <EmptyCard className="m-4">No projects yet. Create one to get a write key.</EmptyCard>
          ) : (
            <table className="w-full text-[13px]" aria-label="Projects">
              <thead>
                <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
                  <th scope="col" className="px-4 py-2 font-medium">
                    Project
                  </th>
                  <th scope="col" className="px-4 py-2 font-medium">
                    IP
                  </th>
                  <th scope="col" className="px-4 py-2 font-medium">
                    Bots
                  </th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">
                    Created
                  </th>
                </tr>
              </thead>
              <tbody>
                {projects.data.map((p) => (
                  <tr
                    key={p.id}
                    className="border-b border-border last:border-0 hover:bg-muted/40"
                    aria-current={p.id === project ? "true" : undefined}
                  >
                    <td className="px-4 py-2">
                      <button
                        type="button"
                        onClick={() => go("/projects", { project: p.id })}
                        className="flex items-center gap-2 text-left"
                      >
                        <span
                          className={
                            p.id === project
                              ? "font-semibold text-accent"
                              : "font-medium hover:underline"
                          }
                        >
                          {p.name}
                        </span>
                        <Mono className="text-[12px] text-muted-foreground">{p.id}</Mono>
                        {p.static && <Badge>static</Badge>}
                      </button>
                    </td>
                    <td className="px-4 py-2">{p.ipMode}</td>
                    <td className="px-4 py-2">{p.botMode}</td>
                    <td className="px-4 py-2 text-right text-muted-foreground">
                      {formatDate(p.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </SectionCard>
        {current && <ProjectDetail key={current.id} project={current} />}
      </div>
      <CreateProjectDialog open={creating} onClose={() => setCreating(false)} />
    </Page>
  );
}

function CreateProjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { go } = useShell();
  const [id, setId] = React.useState("");
  const [name, setName] = React.useState("");
  const [ipMode, setIpMode] = React.useState<IpMode>("hash");
  const [botMode, setBotMode] = React.useState<BotMode>("drop");
  const create = useWrite(createProject, {
    success: (v) => `Created project ${v.name}`,
    error: "Could not create the project",
    invalidate: [keys.projects, keys.config],
    onSuccess: (p) => {
      onClose();
      setId("");
      setName("");
      go("/projects", { project: p.id });
    },
  });
  const valid = ID_RE.test(id) && name.trim().length > 0;
  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="New project"
      description="A project is one source of events (an app, a site, a tenant)."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!valid}
            loading={create.isPending}
            onClick={() => create.mutate({ id, name: name.trim(), ipMode, botMode })}
          >
            Create project
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Name" htmlFor="project-name">
          <TextInput
            id="project-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (!id || id === slug(name)) setId(slug(e.target.value));
            }}
            placeholder="Marketing site"
          />
        </Field>
        <Field label="Id" htmlFor="project-id">
          <TextInput
            id="project-id"
            value={id}
            onChange={(e) => setId(e.target.value)}
            className="font-mono"
            placeholder="marketing"
          />
          {id && !ID_RE.test(id) && (
            <p className="text-[12px] text-destructive">
              Lowercase letters, digits, - and _ (start with a letter or digit).
            </p>
          )}
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="IP addresses">
            <Dropdown
              value={ipMode}
              onValueChange={(v) => setIpMode(v as IpMode)}
              options={IP_MODES}
              aria-label="IP addresses"
            />
          </Field>
          <Field label="Bots">
            <Dropdown
              value={botMode}
              onValueChange={(v) => setBotMode(v as BotMode)}
              options={BOT_MODES}
              aria-label="Bots"
            />
          </Field>
        </div>
      </div>
    </ModalDialog>
  );
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

function ProjectDetail({ project }: { project: Project }) {
  const { can } = useShell();
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="flex flex-col gap-4">
        <SettingsCard project={project} />
        {can("keys:read") && <KeysCard project={project} />}
      </div>
      <div className="flex flex-col gap-4">
        {can("keys:read") && <InstallCard project={project.id} />}
        {can("viewer-token:create") && <WidgetCard project={project.id} />}
        {can("export:run") && <ExportCard project={project.id} />}
      </div>
    </div>
  );
}

function SettingsCard({ project }: { project: Project }) {
  const { can, go, capabilities } = useShell();
  const editable = can("projects:write") && !project.static;
  const deletable = can("projects:delete") && !project.static;
  const [name, setName] = React.useState(project.name);
  const [ipMode, setIpMode] = React.useState(project.ipMode);
  const [botMode, setBotMode] = React.useState(project.botMode);
  const savedGroups = project.clientGroups ?? "trust";
  const [clientGroups, setClientGroups] = React.useState<ClientGroupsMode>(savedGroups);
  const [timezone, setTimezone] = React.useState(project.timezone);
  const [deleting, setDeleting] = React.useState(false);
  const [typed, setTyped] = React.useState("");
  const dirty =
    name !== project.name ||
    ipMode !== project.ipMode ||
    botMode !== project.botMode ||
    clientGroups !== savedGroups ||
    timezone !== project.timezone;
  const save = useWrite(
    () =>
      updateProject(project.id, {
        name: name.trim(),
        ipMode,
        botMode,
        clientGroups,
        ...(timezone !== project.timezone ? { timezone } : {}),
      }),
    {
      success: "Saved the project",
      error: "Could not save the project",
      invalidate: [keys.projects, keys.config],
    },
  );
  const remove = useWrite(() => deleteProject(project.id), {
    success: `Deleted project ${project.id}`,
    error: "Could not delete the project",
    invalidate: [keys.projects, keys.config],
    onSuccess: () => {
      setDeleting(false);
      go("/projects", { project: "" });
    },
  });
  return (
    <SectionCard
      title="Settings"
      description={
        project.static ? "Declared in code: change it in createEvents({ projects })." : undefined
      }
      actions={
        deletable ? (
          <Button
            variant="danger"
            size="sm"
            icon={<Trash2 className="size-4" />}
            onClick={() => {
              setTyped("");
              setDeleting(true);
            }}
          >
            Delete
          </Button>
        ) : null
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Name" htmlFor="settings-name">
          <TextInput
            id="settings-name"
            value={name}
            disabled={!editable}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="IP addresses">
            <Dropdown
              value={ipMode}
              disabled={!editable}
              onValueChange={(v) => setIpMode(v as IpMode)}
              options={IP_MODES}
              aria-label="IP addresses"
            />
          </Field>
          <Field label="Bots">
            <Dropdown
              value={botMode}
              disabled={!editable}
              onValueChange={(v) => setBotMode(v as BotMode)}
              options={BOT_MODES}
              aria-label="Bots"
            />
          </Field>
          <Field label="Accounts from write keys">
            <Dropdown
              value={clientGroups}
              disabled={!editable}
              onValueChange={(v) => setClientGroups(v as ClientGroupsMode)}
              options={CLIENT_GROUPS}
              aria-label="Accounts from write keys"
            />
          </Field>
          <Field label="Report time zone">
            <TimeZonePicker
              value={timezone}
              disabled={!editable || !capabilities.timeZones}
              onChange={setTimezone}
              label="Report time zone"
            />
          </Field>
        </div>
        <p className="text-[12px] text-muted-foreground">
          Reports bucket by local days and weeks of the report time zone
          {capabilities.timeZones ? "" : " (this event store reports in UTC only)"}. Created{" "}
          {formatDate(project.createdAt)}
        </p>
        {editable && (
          <div>
            <Button
              disabled={!dirty || !name.trim()}
              loading={save.isPending}
              onClick={() => save.mutate(undefined)}
            >
              Save
            </Button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        onConfirm={() => remove.mutate(undefined)}
        title={`Delete ${project.name}?`}
        confirmLabel="Delete project"
        danger
        loading={remove.isPending}
        confirmDisabled={typed !== project.id}
      >
        <div className="flex flex-col gap-3 text-[13px]">
          <p>
            Every event, person, account and write key of this project is erased. It cannot be
            undone.
          </p>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">
              Type <Mono className="text-foreground">{project.id}</Mono> to confirm
            </span>
            <TextInput
              aria-label="Project id to confirm"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
        </div>
      </ConfirmDialog>
    </SectionCard>
  );
}

function KeysCard({ project }: { project: Project }) {
  const { can } = useShell();
  const writable = can("keys:write") && !project.static;
  const list = useQuery({ queryKey: keys.keys(project.id), queryFn: () => listKeys(project.id) });
  const [creating, setCreating] = React.useState(false);
  const [label, setLabel] = React.useState("");
  const [revoking, setRevoking] = React.useState<WriteKey | null>(null);
  const create = useWrite(() => createKey(project.id, { label: label.trim() }), {
    success: "Created a write key",
    error: "Could not create the key",
    invalidate: [keys.keys(project.id)],
    onSuccess: () => {
      setCreating(false);
      setLabel("");
    },
  });
  const revoke = useWrite((key: string) => revokeKey(project.id, key), {
    success: "Revoked the key: its events are now rejected",
    error: "Could not revoke the key",
    invalidate: [keys.keys(project.id)],
    onSuccess: () => setRevoking(null),
  });

  return (
    <SectionCard
      title="Write keys"
      description="SDKs authenticate with a write key; revoking one rejects its traffic."
      flush
      actions={
        writable ? (
          <Button
            size="sm"
            variant="secondary"
            icon={<KeyRound className="size-4" />}
            onClick={() => setCreating(true)}
          >
            New key
          </Button>
        ) : null
      }
    >
      {list.isPending ? (
        <LoadingRow label="Loading keys…" />
      ) : list.isError ? (
        <p className="p-4 text-[13px] text-destructive">{errorMessage(list.error)}</p>
      ) : list.data.length === 0 ? (
        <EmptyCard className="m-4">No write keys yet.</EmptyCard>
      ) : (
        <table className="w-full text-[13px]" aria-label="Write keys">
          <thead>
            <tr className="border-b border-border text-left text-[11.5px] uppercase text-muted-foreground">
              <th scope="col" className="px-4 py-2 font-medium">
                Key
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Created
              </th>
              <th scope="col" className="px-4 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((k) => (
              <tr key={k.key} className="border-b border-border last:border-0" data-key={k.key}>
                <td className="px-4 py-2">
                  <span className="block font-medium">{k.label || "Untitled"}</span>
                  <span className="flex items-center gap-1">
                    <Mono
                      className={`truncate text-[12px] ${k.revokedAt ? "text-muted-foreground line-through" : ""}`}
                    >
                      {k.key}
                    </Mono>
                    {!k.revokedAt && (
                      <CopyButton
                        text={k.key}
                        label={`Copy key ${k.label || k.key}`}
                        toastMessage="Write key copied"
                      />
                    )}
                  </span>
                </td>
                <td className="px-4 py-2 text-muted-foreground">{formatDate(k.createdAt)}</td>
                <td className="px-4 py-2 text-right">
                  {k.revokedAt ? (
                    <Badge>revoked</Badge>
                  ) : writable ? (
                    <Button size="sm" variant="ghost" onClick={() => setRevoking(k)}>
                      Revoke
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ModalDialog
        open={creating}
        onClose={() => setCreating(false)}
        title="New write key"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCreating(false)}>
              Cancel
            </Button>
            <Button loading={create.isPending} onClick={() => create.mutate(undefined)}>
              Create key
            </Button>
          </>
        }
      >
        <Field label="Label" htmlFor="key-label">
          <TextInput
            id="key-label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Web app (production)"
          />
        </Field>
      </ModalDialog>
      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.key)}
        title={`Revoke ${revoking?.label || "this key"}?`}
        confirmLabel="Revoke key"
        danger
        loading={revoke.isPending}
      >
        <p className="text-[13px]">
          Clients still sending with <Mono>{revoking?.key}</Mono> get 401 from now on. Events
          already stored are kept.
        </p>
      </ConfirmDialog>
    </SectionCard>
  );
}

function InstallCard({ project }: { project: string }) {
  const list = useQuery({ queryKey: keys.keys(project), queryFn: () => listKeys(project) });
  const key = list.data?.find((k) => !k.revokedAt)?.key;
  return (
    <SectionCard title="Install" description="Point any Segment SDK at this panel.">
      {key ? (
        <InstallSnippets writeKey={key} />
      ) : (
        <p className="text-[13px] text-muted-foreground">Create a write key to get a snippet.</p>
      )}
    </SectionCard>
  );
}

function WidgetCard({ project }: { project: string }) {
  const [group, setGroup] = React.useState("");
  const [expiresIn, setExpiresIn] = React.useState("1h");
  const [minted, setMinted] = React.useState<ViewerTokenResult | null>(null);
  const mint = useWrite(
    () =>
      createViewerToken(project, { ...(group.trim() ? { group: group.trim() } : {}), expiresIn }),
    {
      success: "Minted a viewer token",
      error: "Could not mint the token",
      onSuccess: setMinted,
    },
  );
  const base = ingestBase(apiUrl(""));
  return (
    <SectionCard
      title="Widget"
      description="A read-only, scoped view for your customers. Mint tokens server-side in production."
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Account (optional)" htmlFor="widget-group">
            <TextInput
              id="widget-group"
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              placeholder="acme"
              className="w-[180px] font-mono"
            />
          </Field>
          <Field label="Expires in">
            <Dropdown
              value={expiresIn}
              onValueChange={setExpiresIn}
              options={[
                { value: "1h", label: "1 hour" },
                { value: "1d", label: "1 day" },
                { value: "7d", label: "7 days" },
              ]}
              aria-label="Expires in"
            />
          </Field>
          <Button
            variant="secondary"
            loading={mint.isPending}
            onClick={() => mint.mutate(undefined)}
          >
            Mint token
          </Button>
        </div>
        {minted && (
          <>
            <CodeBlock code={minted.token} label="viewer token" />
            <CodeBlock
              label="widget snippet"
              code={`import { EventsWidget } from "@xtandard/events/react/embed";
import "@xtandard/events/react/styles.css";

<EventsWidget apiBaseUrl="${base}" token={token} theme="inherit" />

// or, without React:
<iframe src="${base}/#token=${minted.token}" style="width:100%;height:720px;border:0"></iframe>`}
            />
            <p className="text-[12px] text-muted-foreground">
              Expires {new Date(minted.expiresAt).toLocaleString()}.
            </p>
          </>
        )}
      </div>
    </SectionCard>
  );
}

function ExportCard({ project }: { project: string }) {
  const toast = useToast();
  const [range, setRange] = React.useState<DateRange>({ preset: "30d" });
  const [busy, setBusy] = React.useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const { from, to } = rangeBounds(range);
      downloadBlob(await exportEvents(project, { from, to }), `${project}-events.ndjson`);
    } catch (error) {
      toast.add("error", "Could not export the events", errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard
      title="Export"
      description="Every event in range as NDJSON (one JSON object per line)."
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Range">
          <DateRangePicker value={range} onChange={setRange} />
        </Field>
        <Button
          variant="secondary"
          icon={<Download className="size-4" />}
          loading={busy}
          onClick={() => void run()}
        >
          Download NDJSON
        </Button>
      </div>
    </SectionCard>
  );
}
