import { Permissions } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { AddRangeDialog } from "../org/PortRanges.tsx";
import { sharedServers } from "../shares/shares.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { toggled } from "../units/startOrder.ts";
import { randomSecret } from "./AppPresets.ts";
import {
  claimsFor,
  EMPTY_VARIABLE,
  fromRecipe,
  published,
  variableProblem,
  type Draft,
  type VariableRow,
} from "./newServerDraft.ts";
import type { useOrgUnits } from "./orgUnits.ts";
import { EMPTY_PORT, exposureOf, protocolsOf, type PortDraft } from "./portDraft.ts";
import { PortFields, type OrgPorts } from "./PortFields.tsx";
import type { RecipeFacts } from "./recipeFacts.ts";
import { REMOVE_MARK, useRowFocus } from "./rowFocus.ts";

function Heading({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </div>
  );
}

const listed = (words: ReadonlyArray<string>) =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const ASK_ADMIN = "An organisation admin can add a public port range under Organisation, Budget.";

/** Says why a recommended public port stays private, which leaves players unable to join from the internet. */
export function PortReach({
  ports,
  facts,
  draft,
  change,
}: {
  readonly ports: OrgPorts;
  readonly facts: RecipeFacts | undefined;
  readonly draft: Draft;
  readonly change: (next: (draft: Draft) => Draft) => void;
}) {
  const [adding, setAdding] = useState(false);
  if (!fromRecipe(draft) || facts === undefined || ports.ranges === undefined) return null;
  const shouldPublish = (port: PortDraft) =>
    exposureOf(port) === "private" &&
    protocolsOf(port.protocol).every((protocol) =>
      facts.ports.some(
        (declared) =>
          declared.containerPort === Number(port.container) &&
          declared.protocol === protocol &&
          declared.exposure === "public",
      ),
    );
  const shut = draft.ports.filter(shouldPublish);
  if (shut.length === 0) return null;
  const room = { ranges: ports.ranges, claims: ports.claims };
  const opened = published(draft.ports, room, shouldPublish);
  const which = `${shut.length === 1 ? "Port" : "Ports"} ${listed(shut.map((port) => port.container))}`;
  const free = opened.some((port, index) => port.exposure !== draft.ports[index]?.exposure);
  const impact =
    facts.kind === "game"
      ? "players cannot join from the internet"
      : "external clients cannot connect";
  let reason = `${which} ${shut.length === 1 ? "is" : "are"} private to this project, so ${impact}.`;
  if (ports.ranges.length === 0) {
    reason = `This organisation has no public port range yet, so ${which.toLowerCase()} ${shut.length === 1 ? "stays" : "stay"} private and ${impact}. ${ASK_ADMIN}`;
  } else if (!free) {
    reason = `Every public port in this organisation's ranges is taken, so ${which.toLowerCase()} ${shut.length === 1 ? "stays" : "stay"} private and ${impact}. ${ASK_ADMIN}`;
  }
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm"
    >
      <Icon name="alert" className="text-warning" />
      <p className="min-w-0 flex-1 basis-60">{reason}</p>
      {free ? (
        <Button size="sm" onClick={() => change((previous) => ({ ...previous, ports: opened }))}>
          <Icon name="globe" />
          Make public
        </Button>
      ) : (
        <GatedButton gate={ports.addRange} size="sm" onClick={() => setAdding(true)}>
          <Icon name="plus" />
          Add port range
        </GatedButton>
      )}
      {adding ? <AddRangeDialog org={ports.org} onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

const recipePortsText = (facts: RecipeFacts | undefined) =>
  (facts?.ports ?? []).map((port) => `${port.containerPort}/${port.protocol}`).join(", ");

function Ports({
  ports,
  list,
  recipePorts,
  onChange,
  children,
}: {
  readonly ports: OrgPorts;
  readonly list: ReadonlyArray<PortDraft>;
  readonly recipePorts: string | null;
  readonly onChange: (ports: ReadonlyArray<PortDraft>) => void;
  readonly children: ReactNode;
}) {
  const focus = useRowFocus();
  return (
    <section className="flex flex-col gap-3">
      <Heading title="Ports">
        <Button
          ref={focus.add}
          size="sm"
          className="pointer-coarse:h-10"
          onClick={() => onChange([...list, EMPTY_PORT])}
        >
          <Icon name="plus" />
          Add port
        </Button>
      </Heading>
      {list.length === 0 && recipePorts ? (
        <p className="text-xs text-muted-foreground">
          The recipe declares {recipePorts}. No public port will be assigned.
        </p>
      ) : null}
      {children}
      {list.length === 0 ? null : (
        <ul ref={focus.list} aria-label="Ports" className="divide-y">
          {list.map((port, index) => (
            <li
              // oxlint-disable-next-line react/no-array-index-key -- rows have no identity but their place
              key={index}
              className="min-w-0 py-3 first:pt-0 last:pb-0"
            >
              <PortFields
                value={port}
                ports={ports}
                claims={claimsFor(list, index, ports.claims)}
                onChange={(next) =>
                  onChange(list.map((each, other) => (other === index ? next : each)))
                }
                onRemove={() => {
                  onChange(list.filter((_, other) => other !== index));
                  focus.removed(index);
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const SECRETS_LABEL = Permissions.permissionOf("secrets.manage").label;

function VariableLine({
  row,
  secretsBlocked,
  problem,
  onChange,
  onRemove,
}: {
  readonly row: VariableRow;
  readonly secretsBlocked: boolean;
  readonly problem: string | null;
  readonly onChange: (row: VariableRow) => void;
  readonly onRemove: () => void;
}) {
  const label = row.key.trim() === "" ? "variable" : row.key.trim();
  return (
    <li className="grid min-w-0 grid-cols-label-value items-center gap-x-3 gap-y-1 @max-xl/form:py-2 @max-xl/form:first:pt-0 @max-xl/form:last:pb-0 @max-xs/form:gap-x-1 @xl/form:flex @xl/form:gap-2 @max-xs/form:[&_input]:px-1.5">
      <Input
        autoCapitalize="none"
        autoCorrect="off"
        aria-label="Name"
        className="min-w-0 font-mono @xl/form:w-52 @xl/form:flex-none"
        placeholder="NAME"
        spellCheck={false}
        aria-invalid={(problem !== null && row.key !== "") || undefined}
        value={row.key}
        onChange={(event) => onChange({ ...row, key: event.target.value })}
      />
      <div className="col-start-1 row-start-2 min-w-0 @xl/form:flex-1 pointer-coarse:[&_button]:size-9">
        {row.secret ? (
          <PasswordInput
            autoCapitalize="none"
            autoCorrect="off"
            aria-label={`Value of ${label}`}
            toggleSubject={label}
            copyable
            value={row.value}
            onChange={(event) => onChange({ ...row, value: event.target.value })}
          />
        ) : (
          <Input
            autoCapitalize="none"
            autoCorrect="off"
            aria-label={`Value of ${label}`}
            className="font-mono"
            placeholder="value"
            value={row.value}
            onChange={(event) => onChange({ ...row, value: event.target.value })}
          />
        )}
      </div>
      <Checkbox
        className="col-start-2 row-start-1 items-center justify-self-center pointer-coarse:min-h-9 [&_button]:mt-0"
        label="Secret"
        checked={row.secret}
        disabled={!row.secret && secretsBlocked}
        onCheckedChange={(secret) => onChange({ ...row, secret })}
      />
      <div className="flex w-20 shrink-0 items-center justify-end gap-1 pointer-coarse:gap-0">
        {row.secret ? (
          <Tooltip content="Generate a random value">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Generate a value for ${label}`}
              className="text-muted-foreground pointer-coarse:size-10"
              onClick={() => onChange({ ...row, value: randomSecret() })}
            >
              <Icon name="refresh" />
            </Button>
          </Tooltip>
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground hover:text-destructive pointer-coarse:size-10"
          aria-label={`Remove variable ${row.key.trim()}`.trimEnd()}
          {...REMOVE_MARK}
          onClick={onRemove}
        >
          <Icon name="trash" />
        </Button>
      </div>
    </li>
  );
}

function Variables({
  rows,
  secrets,
  onChange,
}: {
  readonly rows: ReadonlyArray<VariableRow>;
  readonly secrets?: Capability | undefined;
  readonly onChange: (rows: ReadonlyArray<VariableRow>) => void;
}) {
  const focus = useRowFocus();
  // A revealed password belongs to its row even after an earlier row is removed.
  const [keys, setKeys] = useState(() => rows.map((_, index) => index));
  const secretsBlocked = secrets !== undefined && !secrets.allowed;
  return (
    <section className="flex flex-col gap-3">
      <Heading title="Environment variables">
        <Button
          ref={focus.add}
          size="sm"
          className="pointer-coarse:h-10"
          onClick={() => {
            setKeys([...keys, (keys.at(-1) ?? -1) + 1]);
            onChange([...rows, EMPTY_VARIABLE]);
          }}
        >
          <Icon name="plus" />
          Add variable
        </Button>
      </Heading>
      <p className="-mt-2 text-xs text-muted-foreground">
        These values override project variables.
        {secretsBlocked
          ? ` Secret variables take “${SECRETS_LABEL}”, which you don't have here.`
          : ""}
      </p>
      {rows.length === 0 ? null : (
        <ul
          ref={focus.list}
          aria-label="Environment variables"
          className="flex flex-col @max-xl/form:divide-y @xl/form:gap-2"
        >
          {rows.map((row, index) => (
            <VariableLine
              key={keys[index]}
              row={row}
              secretsBlocked={secretsBlocked}
              problem={variableProblem(row, rows.slice(0, index))}
              onChange={(next) =>
                onChange(rows.map((each, other) => (other === index ? next : each)))
              }
              onRemove={() => {
                setKeys(keys.filter((_, other) => other !== index));
                onChange(rows.filter((_, other) => other !== index));
                focus.removed(index);
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

interface Picker {
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (selected: ReadonlyArray<string>) => void;
}

export const useSharedDependencies = (org: string) => {
  const gate = useCapability({ action: "share.list", targets: { org } });
  const shares = useQuery({ ...orgSharesQuery(org), enabled: gate.allowed });
  const shared = gate.allowed && shares.data ? sharedServers(shares.data.incoming) : [];
  return { gate, shares, shared };
};

function StartsAfter({
  org,
  orgUnits,
  picker,
}: {
  readonly org: string;
  readonly orgUnits: ReturnType<typeof useOrgUnits>;
  readonly picker: Picker;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const { gate, shares, shared } = useSharedDependencies(org);
  const groups = [
    ...orgUnits.rows.map(({ project, units }) => ({ id: project.id, name: project.name, units })),
    {
      id: "shared",
      name: "Shared with you",
      units: shared.map((server) => ({ id: server.id, name: `${server.from} / ${server.name}` })),
    },
  ];
  const needle = search.trim().toLowerCase();
  const matches = groups.flatMap((group) => {
    const units = group.units?.filter((unit) =>
      `${group.name} ${unit.name}`.toLowerCase().includes(needle),
    );
    return units?.length ? [{ ...group, units }] : [];
  });
  const loading =
    orgUnits.projects.isPending ||
    orgUnits.rows.some((row) => row.read.state === "loading") ||
    (gate.allowed && shares.isPending);
  const failed =
    orgUnits.projects.isError ||
    orgUnits.rows.some((row) => row.read.state === "failed") ||
    (gate.allowed && shares.isError);
  const toggle = (id: string) => picker.onChange(toggled(picker.selected, id));
  const close = () => {
    setOpen(false);
    setSearch("");
  };
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-medium">Wait for</h3>
        {picker.selected.map((id) => {
          const group = groups.find((g) => g.units?.some((unit) => unit.id === id));
          const server = group?.units?.find((unit) => unit.id === id);
          const label =
            group && server
              ? group.id === "shared"
                ? server.name
                : `${group.name} / ${server.name}`
              : id;
          return (
            <Button
              key={id}
              type="button"
              className="max-w-full min-w-0 pointer-coarse:h-10"
              title={label}
              size="sm"
              aria-label={`Remove ${label}`}
              onClick={() => toggle(id)}
            >
              <span className="truncate">{label}</span>
              <Icon name="close" />
            </Button>
          );
        })}
        <Tooltip content="Choose servers to start first">
          <Button
            type="button"
            size="icon-sm"
            aria-label="Choose servers to wait for"
            className="pointer-coarse:size-10"
            onClick={() => setOpen(true)}
          >
            <Icon name="plus" />
          </Button>
        </Tooltip>
      </div>
      {open ? (
        <Dialog
          open
          title="Wait for"
          description="Start once these servers are ready. If a readiness check times out, startup continues."
          onClose={close}
          footer={
            <>
              <span className="mr-auto text-xs text-muted-foreground">
                {picker.selected.length} selected
              </span>
              <Button type="button" variant="default" onClick={close}>
                Done
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            <Input
              autoCapitalize="none"
              autoCorrect="off"
              type="search"
              data-autofocus
              aria-label="Find a server or project"
              placeholder="Find server…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="flex max-h-80 flex-col gap-4 overflow-y-auto p-1">
              {matches.map((group) => (
                <fieldset key={group.id} className="flex min-w-0 flex-col gap-1">
                  <legend className="mb-1 max-w-full truncate text-xs text-muted-foreground">
                    {group.name}
                  </legend>
                  {group.units.map((unit) => (
                    <Checkbox
                      key={unit.id}
                      className="min-w-0 rounded-md px-2 py-1 hover:bg-muted pointer-coarse:py-2.5"
                      label={<span className="font-medium wrap-anywhere">{unit.name}</span>}
                      checked={picker.selected.includes(unit.id)}
                      onCheckedChange={() => toggle(unit.id)}
                    />
                  ))}
                </fieldset>
              ))}
              {failed ? (
                <p role="alert" className="text-sm text-destructive">
                  Some servers could not be loaded.
                </p>
              ) : null}
              {loading ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Loading servers…
                </p>
              ) : null}
              {!failed && !loading && matches.length === 0 ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {needle ? "No matching servers." : "No other servers available."}
                </p>
              ) : null}
            </div>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}

export function NetworkStep({
  org,
  ports,
  orgUnits,
  facts,
  draft,
  secrets,
  change,
}: {
  readonly org: string;
  readonly ports: OrgPorts;
  readonly orgUnits: ReturnType<typeof useOrgUnits>;
  readonly facts: RecipeFacts | undefined;
  readonly draft: Draft;
  readonly secrets?: Capability | undefined;
  readonly change: (next: (draft: Draft) => Draft) => void;
}) {
  return (
    <div className="flex flex-col divide-y *:py-4 *:first:pt-0 *:last:pb-0">
      <Ports
        ports={ports}
        list={draft.ports}
        recipePorts={fromRecipe(draft) ? recipePortsText(facts) : null}
        onChange={(next) => change((previous) => ({ ...previous, ports: next }))}
      >
        <PortReach ports={ports} facts={facts} draft={draft} change={change} />
      </Ports>
      <Variables
        rows={draft.variables}
        secrets={secrets}
        onChange={(next) => change((previous) => ({ ...previous, variables: next }))}
      />
      <StartsAfter
        org={org}
        orgUnits={orgUnits}
        picker={{
          selected: draft.startsAfter,
          onChange: (next) => change((previous) => ({ ...previous, startsAfter: next })),
        }}
      />
    </div>
  );
}
