import { useState, type ReactNode } from "react";

import { type BudgetDraft, STARTING_DRAFT } from "../org/budget.ts";
import { BudgetFields } from "../org/BudgetFields.tsx";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Imprime } from "../ui/Imprime.tsx";
import { Meter } from "../ui/Meter.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { Switch } from "../ui/shadcn/switch.tsx";
import { parseAmount, shownAmount } from "../ui/sliderStops.ts";
import { toast } from "../ui/Toaster.tsx";
import { unitView, StateBadge, StatePill } from "../units/UnitState.tsx";
import { mindustry, projects } from "./samples.ts";

function Example({
  title,
  description,
  wide = false,
  children,
}: {
  readonly title: string;
  readonly description: string;
  /** Spans both columns, for examples that change with their width. */
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <Card className={wide ? "col-span-full" : undefined}>
      <CardHeader title={title} description={description} />
      <CardBody className="grid gap-4">{children}</CardBody>
    </Card>
  );
}

const inks = [
  "background",
  "card",
  "popover",
  "brand",
  "success",
  "warning",
  "destructive",
  "info",
] as const;

export function Foundations() {
  return (
    <div data-examples="">
      <Example
        title="Colour"
        description="Change the palette above. The four status colours stay fixed."
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {inks.map((ink) => (
            <div key={ink}>
              <div
                className="mb-1 h-12 rounded-lg border"
                style={{ backgroundColor: `var(--${ink})` }}
              />
              <code className="text-xs">{ink}</code>
            </div>
          ))}
        </div>
      </Example>
      <Example
        title="Typography"
        description="Use Figtree for labels and prose. Reserve Paper Mono for literal values."
      >
        <div className="text-2xl font-heading tracking-heading">Project settings</div>
        <div>
          <p className="font-medium">Game address</p>
          <p className="text-xs text-muted-foreground">Include the port when you connect.</p>
        </div>
        <code className="text-sm">play.example.com:25572</code>
      </Example>
      <Example
        title="Project identity"
        description="Each project keeps its icon, tint and pattern across palettes."
      >
        {projects.map((p) => (
          <Imprime
            key={p.id}
            project={p}
            className="flex items-center gap-2 rounded-lg px-3 py-4 font-semibold"
          >
            <ProjectIcon look={p.look} />
            {p.name}
          </Imprime>
        ))}
      </Example>
      <Example
        title="Status and usage"
        description="Desktop badges and mobile pills show the same state. Meter turns amber at 80% and red at 95%."
      >
        <div className="grid gap-2">
          {projects
            .flatMap((p) => p.servers)
            .filter(
              ({ unit }, i, all) =>
                all.findIndex((s) => unitView(s.unit).label === unitView(unit).label) === i,
            )
            .map(({ unit }) => (
              <div key={unit.id} className="flex flex-wrap items-center gap-3">
                <StateBadge unit={unit} />
                <StatePill unit={unit} />
              </div>
            ))}
        </div>
        {[36, 82, 96].map((value) => (
          <div key={value} className="flex items-center gap-3 text-xs tabular-nums">
            <span>{value}%</span>
            <Meter
              className="bg-foreground/25"
              label={`Usage at ${value}%`}
              value={value}
              max={100}
            />
          </div>
        ))}
      </Example>
    </div>
  );
}

function EditServer() {
  const [name, setName] = useState("survival");
  const [project, setProject] = useState(mindustry.id);
  const error = name.trim() === "" ? "Enter a server name." : null;
  return (
    <Example
      title="Form fields"
      description="Clear the name to check validation. The label and error stay associated with the input."
    >
      <Field label="Server name" error={error}>
        {(id, note) => (
          <Input
            id={id}
            aria-describedby={note}
            aria-invalid={error !== null}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <Field label="Project">
        {(id) => (
          <Select
            id={id}
            value={project}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
            onValueChange={setProject}
          />
        )}
      </Field>
      <div>
        <Button
          variant="brand"
          disabled={error !== null}
          onClick={() => toast("success", "Preview saved", name.trim())}
        >
          Save preview
        </Button>
      </div>
    </Example>
  );
}

function SettingsRows() {
  const [name, setName] = useState("survival");
  const [watched, setWatched] = useState(true);
  const [project, setProject] = useState(mindustry.id);
  return (
    <SettingsGroup title="Settings rows">
      <FieldRow
        label="Name"
        description="Narrow the window: the field drops below its name."
        error={name.trim() === "" ? "Enter a name." : null}
      >
        {(id, describedBy) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={name.trim() === ""}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </FieldRow>
      <FieldRow label="Project" hint="Moving a server keeps its address.">
        {(id, describedBy) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            value={project}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
            onValueChange={setProject}
          />
        )}
      </FieldRow>
      <FieldRow inline label="Alerts" description="Tell the project's members when it stops.">
        {(id, describedBy) => (
          <Switch
            id={id}
            aria-describedby={describedBy}
            checked={watched}
            onCheckedChange={setWatched}
          />
        )}
      </FieldRow>
      <FieldRow label="Created">
        <span className="text-muted-foreground">10 Aug 2026</span>
      </FieldRow>
    </SettingsGroup>
  );
}

const availability = [
  { value: "enabled", label: "Enabled" },
  { value: "disabled", label: "Disabled" },
] as const;

function BudgetExample() {
  const [disabled, setDisabled] = useState(false);
  const [draft, setDraft] = useState<BudgetDraft>(STARTING_DRAFT);
  return (
    <Card>
      <CardHeader
        title="Resource budget"
        actions={
          <Pills
            label="Resource budget state"
            value={disabled ? "disabled" : "enabled"}
            choices={availability}
            onChange={(next) => setDisabled(next === "disabled")}
          />
        }
      />
      <CardBody>
        <BudgetFields draft={draft} onChange={setDraft} disabled={disabled} />
      </CardBody>
    </Card>
  );
}

function AllocationExample() {
  const [cpu, setCpu] = useState("2");
  const amount = parseAmount(cpu);
  const remaining = amount === null ? null : 4 - amount;
  return (
    <Card>
      <CardHeader title="CPU allocation" />
      <CardBody>
        <div data-allocation="">
          <ResourceSlider
            label="CPU"
            unit="cores"
            value={cpu}
            onChange={setCpu}
            stops={[0.5, 1, 2, 4, 8]}
            available={4}
            error={
              cpu !== "" && (amount === null || amount === 0)
                ? "Enter a positive CPU limit."
                : undefined
            }
            hint={
              remaining === null
                ? "4 cores available"
                : remaining === 0
                  ? "All 4 cores allocated"
                  : shownAmount(Math.max(0, remaining)) + " of 4 cores left"
            }
          />
        </div>
      </CardBody>
    </Card>
  );
}

export function Controls() {
  const [loading, setLoading] = useState(false);
  const [disabled, setDisabled] = useState(false);

  return (
    <div data-examples="">
      <BudgetExample />
      <AllocationExample />
      <Example
        title="Buttons"
        description="Toggle each state to inspect focus, size and the loading indicator."
      >
        <div className="flex flex-wrap gap-5">
          <Checkbox label="Loading" checked={loading} onCheckedChange={setLoading} />
          <Checkbox label="Disabled" checked={disabled} onCheckedChange={setDisabled} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(["brand", "default", "outline", "secondary", "ghost", "destructive"] as const).map(
            (variant) => (
              <Button
                key={variant}
                variant={variant}
                loading={loading}
                disabled={disabled}
                onClick={() => toast("info", "Button pressed", variant)}
                className="capitalize"
              >
                {variant}
              </Button>
            ),
          )}
        </div>
      </Example>
      <EditServer />
      <SettingsRows />
      <Example title="Badges" description="Use short, explicit labels for state and resource kind.">
        <div className="flex flex-wrap gap-2">
          {(["neutral", "success", "info", "warning", "danger", "outline"] as const).map((tone) => (
            <Badge key={tone} tone={tone} className="capitalize">
              {tone}
            </Badge>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {(["game", "web", "database", "service", "transfer"] as const).map((tone) => (
            <Badge key={tone} tone={tone} className="capitalize">
              {tone}
            </Badge>
          ))}
        </div>
      </Example>
    </div>
  );
}

function Callouts() {
  const [dismissed, setDismissed] = useState(false);
  return (
    <Example
      wide
      title="Callouts"
      description="Pick the tone by meaning. Keep the title short and put what to do next in the actions."
    >
      <div data-callout-gallery="" className="grid gap-3">
        <Callout tone="note" title="Backups stay on this node">
          Add a destination in the organisation settings to keep a copy elsewhere.
        </Callout>
        <Callout
          tone="info"
          title="alloco 0.4.2 is ready"
          actions={
            <>
              <Button size="sm">
                <Icon name="refresh" />
                Update node
              </Button>
              <Button size="sm">What&apos;s new</Button>
            </>
          }
        >
          Restarts the panel for about 20 seconds. Servers keep running.
        </Callout>
        <Callout tone="success" title="survival-eu is reachable">
          Players can join at play.example.net:6567.
        </Callout>
        <Callout
          tone="warning"
          title="19 checks need refreshing"
          actions={
            <Button size="sm">
              <Icon name="refresh" />
              Run checks
            </Button>
          }
        >
          They last ran 3 days ago. Run them again to see the node&apos;s current state.
        </Callout>
        <Callout
          tone="danger"
          title="Setup failed"
          actions={
            <>
              <Button size="sm">View steps</Button>
              <Button size="sm">
                <Icon name="trash" />
                Delete
              </Button>
              <Button size="sm">
                <Icon name="refresh" />
                Retry
              </Button>
            </>
          }
        >
          Three actions stay below the text at any width.
        </Callout>
        <Callout tone="danger" title="Ran out of memory">
          This server used all of its 2 GiB memory limit and was stopped. Give it more memory in
          Settings.
        </Callout>
        {dismissed ? (
          <div>
            <Button size="sm" onClick={() => setDismissed(false)}>
              Show the dismissible note
            </Button>
          </div>
        ) : (
          <Callout
            tone="note"
            title="Ports are shared across the node"
            onDismiss={() => setDismissed(true)}
          >
            Another project may already use a port you pick. alloco suggests a free one.
          </Callout>
        )}
        <Callout tone="warning">
          A body without a title for a one-off sentence that still needs to stand apart.
        </Callout>
        <Callout tone="info" busy>
          Restarting alloco… The panel reconnects once alloco answers again.
        </Callout>
      </div>
      <div className="grid gap-2">
        <Callout inline tone="note">
          Only a process that starts as root holds these capabilities.
        </Callout>
        <Callout inline tone="info">
          This server is running. The public port will be published the next time it starts.
        </Callout>
        <Callout inline tone="success">
          *.example.net is approved for this organisation, so no TXT record is needed.
        </Callout>
        <Callout
          inline
          tone="warning"
          title="Updated elsewhere."
          actions={
            <Button size="sm" variant="ghost">
              Reload latest
            </Button>
          }
        >
          Reload the latest version before saving.
        </Callout>
        <Callout inline tone="danger">
          survival-eu-with-a-very-long-name-that-should-wrap-anywhere-on-a-narrow-phone could not be
          reached.
        </Callout>
      </div>
    </Example>
  );
}

export function Feedback() {
  const [confirm, setConfirm] = useState(false);
  const [failed, setFailed] = useState(true);
  return (
    <div data-examples="">
      <Example
        title="Confirm a change"
        description="Try keyboard navigation, Escape and focus return. The example never sends a request."
      >
        <div>
          <Button variant="destructive" onClick={() => setConfirm(true)}>
            <Icon name="trash" />
            Delete snapshot
          </Button>
        </div>
        {confirm ? (
          <ConfirmDialog
            title="Delete the sample snapshot?"
            confirmLabel="Delete snapshot"
            onClose={() => setConfirm(false)}
            pending={false}
            onConfirm={() => {
              setConfirm(false);
              toast("success", "Sample deletion confirmed");
            }}
          >
            This only tests the confirmation dialog. Your snapshots are safe.
          </ConfirmDialog>
        ) : null}
      </Example>
      <Callouts />
      <Example
        title="Notifications"
        description="Use a toast for a short acknowledgement. Keep actionable errors on the page."
      >
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => toast("success", "Sample saved")}>Success</Button>
          <Button onClick={() => toast("info", "Backup in progress")}>Info</Button>
          <Button
            onClick={() => toast("danger", "Upload failed", "Check your connection and try again.")}
          >
            Error
          </Button>
        </div>
      </Example>
      <Example
        title="Recoverable error"
        description="Retry the failed read, then restore the example to test again."
      >
        {failed ? (
          <ProblemBanner
            error={new Error("The node did not respond.")}
            title="Could not load servers"
          />
        ) : (
          <div role="status">
            <Badge tone="success">Connected</Badge>
          </div>
        )}
        <div>
          <Button onClick={() => setFailed(!failed)}>
            {failed ? "Try again" : "Simulate failure"}
          </Button>
        </div>
      </Example>
      <Example
        title="Empty state"
        description="Explain why a list is empty and offer a way forward."
      >
        <EmptyState icon="archive" title="No snapshots">
          Your first snapshot will appear here after the backup completes.
        </EmptyState>
      </Example>
    </div>
  );
}
