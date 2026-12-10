import { useQuery } from "@tanstack/react-query";
import { useId } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { domainSettingsQuery, useUpdateDomainSettings } from "../api/network.ts";
import { same, useEdit } from "../api/seen.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { cn } from "../ui/cn.ts";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertDescription } from "../ui/reui/alert.tsx";

type Policy = Schemas["DomainVerificationPolicy"];

interface Draft {
  readonly policy: Policy;
  readonly resolvers: string;
}

const draftOf = (settings: Schemas["DomainSettings"]): Draft => ({
  policy: settings.domainVerification,
  resolvers: settings.dnsResolvers.join(", "),
});

const resolversOf = (text: string) =>
  text
    .split(/[\s,]+/u)
    .map((each) => each.trim())
    .filter(Boolean);

const CHOICES: ReadonlyArray<{
  readonly value: Policy;
  readonly label: string;
  readonly description: string;
  readonly recommended: boolean;
}> = [
  {
    value: "required",
    label: "Required",
    description: "Verify ownership with a TXT record before routing.",
    recommended: true,
  },
  {
    value: "first_claim_wins",
    label: "First claim wins",
    description: "First organisation to claim a hostname routes it.",
    recommended: false,
  },
];

function PolicyChoices({
  value,
  disabled,
  onChange,
}: {
  readonly value: Policy;
  readonly disabled: boolean;
  readonly onChange: (policy: Policy) => void;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label="Verification policy" className="grid gap-2 sm:grid-cols-2">
      {CHOICES.map((choice) => (
        <label
          key={choice.value}
          className={cn(
            "flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors has-checked:border-foreground/40 has-checked:bg-muted/40 has-focus-visible:ring-3 has-focus-visible:ring-ring/35",
            disabled && "cursor-not-allowed opacity-70",
          )}
        >
          <input
            type="radio"
            name={name}
            className="mt-0.5 accent-foreground"
            checked={value === choice.value}
            disabled={disabled}
            onChange={() => onChange(choice.value)}
          />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
              {choice.label}
              {choice.recommended ? <Badge tone="success">Recommended</Badge> : null}
            </span>
            <span className="text-xs text-muted-foreground">{choice.description}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

function PolicyForm({ settings }: { readonly settings: Schemas["DomainSettings"] }) {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const save = useUpdateDomainSettings();
  const edit = useEdit(settings, draftOf);
  const resolvers = resolversOf(edit.value.resolvers);
  const problem =
    resolvers.length === 0 || resolvers.length > 4 ? "List one to four resolver addresses." : null;
  const changed = !edit.moved && !same(edit.value, draftOf(edit.base));
  return (
    <Card>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (problem !== null || !changed) return;
          save.mutate(
            {
              revision: edit.revision,
              domainVerification: edit.value.policy,
              dnsResolvers: resolvers,
            },
            { onSuccess: edit.restart },
          );
        }}
      >
        <CardHeader
          title="Domain verification"
          description="How a server's hostname is shown to be its organisation's before it routes."
        />
        <CardBody className="flex flex-col gap-4">
          <PolicyChoices
            value={edit.value.policy}
            disabled={!gate.allowed}
            onChange={(policy) => edit.set({ ...edit.value, policy })}
          />
          {edit.value.policy === "first_claim_wins" ? (
            <Alert variant="warning" role="status">
              <AlertDescription>
                Any organisation on this node can claim an unclaimed hostname. Existing verified
                domains stay protected.
              </AlertDescription>
            </Alert>
          ) : null}
          <Field
            label="Fallback DNS resolvers"
            hint="Asked when a zone's own nameservers cannot be. One to four IP addresses."
            error={edit.value.resolvers === "" ? null : problem}
            className="max-w-md"
          >
            {(id, hint) => (
              <Input
                id={id}
                className="font-mono"
                aria-describedby={hint}
                autoComplete="off"
                spellCheck={false}
                disabled={!gate.allowed}
                value={edit.value.resolvers}
                onChange={(event) => edit.set({ ...edit.value, resolvers: event.target.value })}
              />
            )}
          </Field>
          <ChangedSince moved={edit.moved} onRestart={edit.restart} />
          <ProblemBanner error={save.error} />
        </CardBody>
        {gate.state === "denied" ? null : (
          <div className="flex justify-end border-t bg-muted/30 px-4 py-3">
            <GatedButton
              gate={gate}
              type="submit"
              variant="default"
              loading={save.isPending}
              disabled={!changed || problem !== null}
            >
              Save
            </GatedButton>
          </div>
        )}
      </form>
    </Card>
  );
}

export function DomainPolicy() {
  const settings = useQuery(domainSettingsQuery);
  return <Loaded query={settings}>{(loaded) => <PolicyForm settings={loaded} />}</Loaded>;
}
