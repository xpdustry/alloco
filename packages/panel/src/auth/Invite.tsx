import { useQuery } from "@tanstack/react-query";
import { Box, Folder } from "lucide-react";
import { useState, type ReactNode } from "react";

import { inviteQuery, useAcceptInvite, useSignUp } from "../api/auth.ts";
import { orgOfScope } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { isNotFound } from "../api/problem.ts";
import { homeOf, navigate } from "../navigation/router.ts";
import { previewScopesOf } from "../org/invites.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { Imprime } from "../ui/Imprime.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { Doorway } from "./Doorway.tsx";
import { PasswordInput } from "./PasswordInput.tsx";
import { confirmError, MIN_PASSWORD, passwordError, usernameError } from "./setup.ts";
import { SignInForm } from "./SignIn.tsx";

const codeOf = () => new URLSearchParams(globalThis.location.search).get("code") ?? "";

/** Finds where to land before leaving: the used-up invite must be gone before the session's reads reset. */
const landed = async ({ scope }: Schemas["Membership"]) => {
  const org = homeOf(scope) === "/" ? await orgOfScope(scope).catch(() => null) : null;
  navigate(homeOf(scope, org), { replace: true });
};

function Preview({ invite }: { readonly invite: Schemas["InvitePreview"] }) {
  const places = previewScopesOf(invite);
  const first = places[0];
  return (
    <div className="mb-4 border-b pb-4 text-sm wrap-anywhere">
      <p>
        Join <span className="font-medium">{invite.organisationName ?? "this node"}</span> as{" "}
        <span className="font-medium">{invite.roleName}</span>.
      </p>
      {places.length <= 1 && first !== undefined ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Access to <span className="font-medium text-foreground">{first.label}</span>. Expires{" "}
          <Time at={invite.expiresAt} />.
        </p>
      ) : (
        <>
          <p className="mt-1 text-xs text-muted-foreground">
            Access to <span className="font-medium text-foreground">{places.length} scopes</span>.
            Expires <Time at={invite.expiresAt} />.
          </p>
          <ul
            aria-label="Invited scopes"
            className="mt-2 flex max-h-36 flex-wrap gap-1.5 overflow-y-auto"
          >
            {places.map(({ scope, kind, label }) => {
              const Glyph = kind === "unit" ? Box : Folder;
              return (
                <li key={scope} className="max-w-full">
                  <Badge
                    tone="outline"
                    className="h-auto max-w-full gap-1.5 py-0.5 text-xs font-normal wrap-anywhere whitespace-normal"
                  >
                    <Glyph aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                    <span>{label}</span>
                  </Badge>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function WithInvite({
  code,
  children,
}: {
  readonly code: string;
  readonly children: ReactNode | ((preview: Schemas["InvitePreview"]) => ReactNode);
}) {
  const invite = useQuery({ ...inviteQuery(code), enabled: code !== "" });
  if (code === "") {
    return <ProblemBanner error="This invite link is missing a code. Ask for a new invite link." />;
  }
  if (isNotFound(invite.error)) {
    return (
      <ProblemBanner
        error={invite.error}
        title="This invite link no longer works"
        hint="It has expired, was already used, or was withdrawn. Ask the person who invited you for a new link."
        replaces
      />
    );
  }
  return (
    <Loaded query={invite}>
      {(preview) => (
        <>
          <Preview invite={preview} />
          {typeof children === "function" ? children(preview) : children}
        </>
      )}
    </Loaded>
  );
}

const signUpErrors = (username: string, password: string, confirm: string) => ({
  username: usernameError(username),
  password: passwordError(password),
  confirm: confirmError(password, confirm),
});

function SignUpForm({ code }: { readonly code: string }) {
  const signUp = useSignUp(landed);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [tried, setTried] = useState(false);
  const errors = signUpErrors(username, password, confirm);
  const shown = (error: string | null) => (tried ? error : null);
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        if (Object.values(errors).some((error) => error !== null)) return;
        signUp.mutate({ code, username: username.trim(), password });
      }}
    >
      <Field
        label="Username"
        hint="Lowercase letters, numbers, dots, hyphens, or underscores."
        error={shown(errors.username)}
      >
        {(id, describedBy) => (
          <Input
            id={id}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoCorrect="off"
            required
            aria-describedby={describedBy}
            aria-invalid={shown(errors.username) !== null || undefined}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        )}
      </Field>
      <Field
        label="Password"
        hint={password === "" ? `At least ${MIN_PASSWORD} characters.` : undefined}
        error={shown(errors.password)}
      >
        {(id, describedBy) => (
          <PasswordInput
            id={id}
            strength
            autoComplete="new-password"
            required
            aria-describedby={describedBy}
            aria-invalid={shown(errors.password) !== null || undefined}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        )}
      </Field>
      <Field label="Confirm password" error={shown(errors.confirm)}>
        {(id, describedBy) => (
          <PasswordInput
            id={id}
            autoComplete="new-password"
            required
            aria-describedby={describedBy}
            aria-invalid={shown(errors.confirm) !== null || undefined}
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
          />
        )}
      </Field>
      <ProblemBanner error={signUp.error} />
      <Button type="submit" variant="brand" size="lg" loading={signUp.isPending}>
        Create account and join
      </Button>
    </form>
  );
}

export function InviteSignUp() {
  const [code] = useState(codeOf);
  const [existing, setExisting] = useState(false);
  return (
    <Doorway title="You're invited" wide>
      <WithInvite code={code}>
        {existing ? <SignInForm /> : <SignUpForm code={code} />}
        <p className="mt-4 text-center text-xs text-muted-foreground">
          {existing ? "Don't have an account? " : "Already have an account? "}
          <button
            type="button"
            className="text-foreground underline focus-ring pointer-coarse:py-2"
            onClick={() => setExisting(!existing)}
          >
            {existing ? "Create an account" : "Sign in to accept"}
          </button>
        </p>
      </WithInvite>
    </Doorway>
  );
}

export function AcceptInvite() {
  const [code] = useState(codeOf);
  const accept = useAcceptInvite();
  return (
    <div className="mx-auto w-full max-w-lg md:py-16">
      <Card className="p-4 max-md:mobile-section sm:p-6">
        <Imprime className="-mx-4 -mt-4 mb-4 border-b sm:-mx-6 sm:-mt-6">
          <ScreenHeading standalone className="flex min-h-20 items-center px-4 text-xl sm:px-6">
            You're invited
          </ScreenHeading>
        </Imprime>
        <WithInvite code={code}>
          {(preview) => (
            <>
              <p className="mb-3 text-xs text-muted-foreground">
                {previewScopesOf(preview).length > 1
                  ? "If you already have a role on any of these scopes, accepting replaces it."
                  : "If you already have a role at this scope, accepting replaces it."}
              </p>
              <ProblemBanner className="mb-3" error={accept.error} />
              <Button
                variant="brand"
                className="self-end pointer-coarse:h-11"
                loading={accept.isPending}
                onClick={() => accept.mutate(code, { onSuccess: (made) => void landed(made) })}
              >
                Accept invite
              </Button>
            </>
          )}
        </WithInvite>
      </Card>
    </div>
  );
}
