import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { requestsQuery, rolesQuery, useDecideRequest } from "../api/auth.ts";
import { orgsQuery, projectQuery, unitQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { volumesQuery } from "../api/storage.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page, Section } from "../ui/Page.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import {
  actionWords,
  constraintLines,
  homeOf,
  KIND_WORDS,
  targetLines,
  type Ref,
  type RefKind,
  type TargetLine,
} from "./requestWords.ts";

type ApprovalRequest = Schemas["ApprovalRequest"];

const STATES: Readonly<
  Record<ApprovalRequest["state"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  asked: { label: "Pending", tone: "warning" },
  allowed: { label: "Approved", tone: "success" },
  rejected: { label: "Denied", tone: "outline" },
  expired: { label: "Expired", tone: "neutral" },
};

const listFormat = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

interface Home {
  readonly org: string | undefined;
  readonly project: string | undefined;
}

const useProjectOfUnit = (unit: string | undefined) =>
  useQuery({ ...unitQuery(unit ?? ""), enabled: unit !== undefined, retry: false }).data?.unit
    .projectId;

const useOrgOfProject = (project: string | undefined) =>
  useQuery({ ...projectQuery(project ?? ""), enabled: project !== undefined, retry: false }).data
    ?.project.organisationId;

const useHome = (targets: Schemas["Targets"]): Home => {
  const named = homeOf(targets);
  const unitProject = useProjectOfUnit(named.unit);
  const project = named.project ?? unitProject;
  const projectOrg = useOrgOfProject(project);
  return { org: named.org ?? projectOrg, project };
};

function RawId({ id }: { readonly id: string }) {
  return <span className="font-mono text-xs">{id}</span>;
}

function Named({ name, id }: { readonly name: string | undefined; readonly id: string }) {
  return name === undefined ? <RawId id={id} /> : <span>{name}</span>;
}

interface RefProps {
  readonly id: string;
  readonly home: Home;
}

function OrgRef({ id }: RefProps) {
  const orgs = useQuery(orgsQuery);
  return <Named id={id} name={orgs.data?.organisations.find((org) => org.id === id)?.name} />;
}

function ProjectRef({ id }: RefProps) {
  const project = useQuery({ ...projectQuery(id), retry: false });
  return <Named id={id} name={project.data?.project.name} />;
}

function UnitRef({ id }: RefProps) {
  const unit = useQuery({ ...unitQuery(id), retry: false });
  return <Named id={id} name={unit.data?.unit.name} />;
}

function VolumeRef({ id, home }: RefProps) {
  const volumes = useQuery({
    ...volumesQuery(home.project ?? ""),
    enabled: home.project !== undefined,
    retry: false,
  });
  return <Named id={id} name={volumes.data?.volumes.find((volume) => volume.id === id)?.name} />;
}

function RoleRef({ id, home }: RefProps) {
  const roles = useQuery({
    ...rolesQuery(home.org ?? ""),
    enabled: home.org !== undefined,
    retry: false,
  });
  return <Named id={id} name={roles.data?.roles.find((role) => role.id === id)?.name} />;
}

const REF_NAMES: Readonly<Record<RefKind, (props: RefProps) => ReactNode>> = {
  org: OrgRef,
  project: ProjectRef,
  unit: UnitRef,
  volume: VolumeRef,
  role: RoleRef,
  node: () => <span>This node</span>,
  person: ({ id }) => <RawId id={id} />,
};

function RefName({ target, home }: { readonly target: Ref; readonly home: Home }) {
  const Name = REF_NAMES[target.kind];
  return <Name id={target.id} home={home} />;
}

function Lines({
  lines,
  home,
}: {
  readonly lines: ReadonlyArray<TargetLine>;
  readonly home: Home;
}) {
  if (lines.length === 0) return null;
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
      {lines.map((line) => (
        <div key={line.key} className="flex min-w-0 gap-2">
          <dt className="shrink-0 text-muted-foreground">{line.label}</dt>
          <dd className="min-w-0 truncate">
            {"ref" in line.value ? (
              <>
                {line.label === KIND_WORDS[line.value.ref.kind] ? null : (
                  <span className="text-muted-foreground">{KIND_WORDS[line.value.ref.kind]} </span>
                )}
                <RefName target={line.value.ref} home={home} />
              </>
            ) : (
              <span className="font-mono">{line.value.text}</span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type Decision = Schemas["RequestDecision"];

const DECIDED: Readonly<
  Record<Decision, (token: string, action: string) => Parameters<typeof toast>>
> = {
  allow_once: (token, action) => ["success", "Approved once", `${token} may ${action} one time.`],
  allow_session: (token, action) => [
    "success",
    "Approved for this session",
    `${token} may ${action} for the next hour without asking again.`,
  ],
  reject: (token, action) => ["info", "Request denied", `${token} may not ${action}.`],
};

function Decisions({ request }: { readonly request: ApprovalRequest }) {
  const decide = useDecideRequest((decision) =>
    toast(...DECIDED[decision](request.tokenName, actionWords(request.action))),
  );
  const pending = (decision: Decision) =>
    decide.isPending && decide.variables.decision === decision;
  const answer = (decision: Decision) => decide.mutate({ requestId: request.id, decision });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="ghost"
        size="sm"
        className="text-destructive-foreground"
        loading={pending("reject")}
        disabled={decide.isPending}
        onClick={() => answer("reject")}
      >
        Deny
      </Button>
      <Button
        size="sm"
        variant="outline"
        loading={pending("allow_session")}
        disabled={decide.isPending}
        onClick={() => answer("allow_session")}
      >
        Approve for session
      </Button>
      <Button
        variant="default"
        size="sm"
        loading={pending("allow_once")}
        disabled={decide.isPending}
        onClick={() => answer("allow_once")}
      >
        Approve once
      </Button>
    </div>
  );
}

function Heading({ request }: { readonly request: ApprovalRequest }) {
  const state = STATES[request.state];
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <p className="text-sm break-words">
          <span className="font-medium">{request.tokenName}</span> asked to{" "}
          {actionWords(request.action)}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
          Requested <Time at={request.createdAt} />
          {request.state === "asked" ? (
            <>
              , expires <Time at={request.expiresAt} />
            </>
          ) : null}
        </p>
      </div>
      <Badge tone={state.tone}>{state.label}</Badge>
    </div>
  );
}

function Context({ request }: { readonly request: ApprovalRequest }) {
  const home = useHome(request.targets);
  return (
    <>
      {request.reason === null ? null : (
        <p className="text-sm text-muted-foreground">“{request.reason}”</p>
      )}
      <Lines lines={targetLines(request.targets)} home={home} />
      <Lines lines={constraintLines(request.constraints)} home={home} />
      {request.additionalChecks.length === 0 ? null : (
        <p className="text-xs text-muted-foreground">
          Also requires permission to{" "}
          {listFormat.format(request.additionalChecks.map((check) => actionWords(check.action)))}.
        </p>
      )}
    </>
  );
}

function RequestCard({ request }: { readonly request: ApprovalRequest }) {
  return (
    <Card>
      <CardBody className="flex flex-col gap-3">
        <Heading request={request} />
        <Context request={request} />
        {request.state === "asked" ? <Decisions request={request} /> : null}
      </CardBody>
    </Card>
  );
}

export function Approvals() {
  const requests = useQuery(requestsQuery);
  return (
    <Page
      title="Approvals"
      description="Actions requested by your agent tokens outside their standing permissions. Nothing runs until you approve it."
    >
      <Loaded query={requests}>
        {({ requests: list }) => {
          const asked = list.filter((request) => request.state === "asked");
          const answered = list.filter((request) => request.state !== "asked");
          return (
            <>
              <Section
                title={
                  <>
                    Pending
                    <Badge tone="outline" className="tabular-nums">
                      {asked.length}
                    </Badge>
                  </>
                }
              >
                {asked.length === 0 ? (
                  <Card>
                    <EmptyState icon="inbox" title="No pending requests">
                      Requests appear here when an agent token needs approval for an action outside
                      its permissions.
                    </EmptyState>
                  </Card>
                ) : (
                  asked.map((request) => <RequestCard key={request.id} request={request} />)
                )}
              </Section>
              {answered.length === 0 ? null : (
                <Section title="Past requests">
                  {answered.map((request) => (
                    <RequestCard key={request.id} request={request} />
                  ))}
                </Section>
              )}
            </>
          );
        }}
      </Loaded>
    </Page>
  );
}
