import { useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { recipePortsOf } from "../projects/newServerDraft.ts";
import { boundsOf, type RecipeProfile, type RecipeVariable } from "../projects/recipeFacts.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card } from "../ui/Card.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Pills } from "../ui/Pills.tsx";
import { profileOf, resourcesOf } from "./catalogue.ts";
import { ShareGroups } from "./ShareGroups.tsx";

function Row({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 text-sm">
      <dt className="w-20 shrink-0 pt-1 text-xs text-muted-foreground @md:w-24">{title}</dt>
      <dd className="min-w-0 flex-1 leading-6 wrap-anywhere">{children}</dd>
    </div>
  );
}

const protocolName = { tcp: "TCP", udp: "UDP", both: "TCP + UDP" };

function Runtime({
  recipe,
  info,
}: {
  readonly recipe: Schemas["Recipe"];
  readonly info: RecipeProfile;
}) {
  const defaults = resourcesOf(info);
  const ports = recipePortsOf(info);
  return (
    <section className="min-w-0 p-4 @lg:p-5">
      <h2 className="mb-3 text-sm font-medium">Server defaults</h2>
      <dl className="flex flex-col gap-2">
        <Row title="Slug">
          <CopyableValue text={recipe.slug} what="Recipe slug" />
        </Row>
        {info.version ? <Row title="Version">{info.version}</Row> : null}
        <Row title="CPU">{defaults.cpu}</Row>
        <Row title="Memory">{defaults.memory}</Row>
        <Row title="Processes">{defaults.processes}</Row>
        {info.volumes.length > 0 ? (
          <Row title="Storage">
            {info.volumes.map((volume) => (
              <div key={volume.name} className="flex flex-wrap items-center gap-x-2">
                <span>{volume.sizeGiB} GiB</span>
                <CopyableValue
                  text={volume.target}
                  what="Mount path"
                  className="text-muted-foreground"
                />
              </div>
            ))}
          </Row>
        ) : null}
        <Row title="Ports">
          {ports.length
            ? ports.map((port) => (
                <div key={port.container} className="flex flex-wrap gap-x-2">
                  <span className="font-mono text-xs leading-6">{port.container}</span>
                  <span className="text-xs leading-6 text-muted-foreground">
                    {protocolName[port.protocol]}
                  </span>
                  {ports.length > 1 ? (
                    <span className="text-xs leading-6 text-muted-foreground">
                      {info.ports
                        .filter((each) => String(each.containerPort) === port.container)
                        .map((each) => each.name)
                        .filter(Boolean)
                        .join(", ")}
                    </span>
                  ) : null}
                </div>
              ))
            : "None"}
        </Row>
        {info.image ? (
          <Row title="Image">
            <CopyableValue text={info.image} what="Image" />
          </Row>
        ) : null}
        <Row title="Console">{info.console ? "Interactive" : "Logs only"}</Row>
        {recipe.shareGroups.length ? (
          <Row title="Share groups">
            <ShareGroups groups={recipe.shareGroups} />
          </Row>
        ) : null}
      </dl>
    </section>
  );
}

const TYPES = { string: "Text", integer: "Integer", boolean: "Yes or no", choice: "Choice" };

function Variable({ variable }: { readonly variable: RecipeVariable }) {
  return (
    <li className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <code className="text-xs wrap-anywhere select-all">{variable.key}</code>
        <span className="text-xs text-muted-foreground">
          {TYPES[variable.type]}
          {boundsOf(variable)}
        </span>
        {variable.secret ? (
          <Badge tone="outline" size="sm">
            Secret
          </Badge>
        ) : null}
        {variable.required ? (
          <Badge tone="outline" size="sm">
            Required
          </Badge>
        ) : null}
        {!variable.secret && variable.defaultValue !== null ? (
          <span className="text-xs wrap-anywhere text-muted-foreground">
            Default <span className="font-mono text-foreground">{variable.defaultValue}</span>
          </span>
        ) : null}
      </div>
      {variable.description ? (
        <p className="text-xs leading-5 wrap-anywhere text-muted-foreground">
          {variable.description}
        </p>
      ) : null}
      {variable.options?.length ? (
        <span className="text-xs wrap-anywhere text-muted-foreground">
          <span className="mr-2">Options</span>
          {variable.options.join(", ")}
        </span>
      ) : null}
    </li>
  );
}

const PHASES = [
  { value: "install", label: "Install" },
  { value: "update", label: "Update" },
  { value: "reinstall", label: "Reinstall" },
] as const;

function Steps({ info }: { readonly info: RecipeProfile }) {
  const [phase, setPhase] = useState<keyof RecipeProfile["steps"]>("install");
  const steps = info.steps[phase];
  const wiping = phase === "reinstall" && info.wipe.length > 0;
  return (
    <section className="flex flex-col gap-3 p-4 @lg:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 pointer-coarse:[&_button]:min-h-9">
        <h2 className="text-sm font-medium">Steps</h2>
        <Pills label="Recipe steps" choices={PHASES} value={phase} onChange={setPhase} />
      </div>
      {wiping ? (
        <div className="text-xs leading-5 text-warning-foreground">
          <p>Reinstall deletes these paths first.</p>
          <ul className="list-inside list-disc font-mono wrap-anywhere">
            {info.wipe.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {phase !== "install" && steps === info.steps.install && steps.length > 0 ? (
        <p className="text-xs text-muted-foreground">Uses the install steps.</p>
      ) : null}
      {steps.length ? (
        <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm wrap-anywhere marker:text-muted-foreground">
          {steps.map((step, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- a step's position in this immutable revision is its identity
            <li key={index} className="pl-1">
              {step.name ?? step.source}
              {step.name ? (
                <span className="ml-2 text-xs text-muted-foreground">{step.source}</span>
              ) : null}
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-xs text-muted-foreground">No steps defined.</p>
      )}
    </section>
  );
}

export function Overview({ recipe }: { readonly recipe: Schemas["Recipe"] }) {
  const info = profileOf(recipe.latestRevision);
  return (
    <Card className="@container">
      {info.description ? (
        <p className="border-b px-4 py-3 wrap-anywhere text-muted-foreground @lg:px-5">
          {info.description}
        </p>
      ) : null}
      <div className="grid min-w-0 divide-y @2xl:grid-cols-2 @2xl:divide-x @2xl:divide-y-0">
        <Runtime recipe={recipe} info={info} />
        <div className="min-w-0 divide-y">
          {info.variables.length ? (
            <section className="p-4 @lg:p-5">
              <h2 className="mb-3 text-sm font-medium">Variables</h2>
              <ul className="flex flex-col gap-3">
                {info.variables.map((variable) => (
                  <Variable variable={variable} key={variable.key} />
                ))}
              </ul>
            </section>
          ) : null}
          <Steps info={info} />
        </div>
      </div>
    </Card>
  );
}
