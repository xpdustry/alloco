import { useState, type ReactNode } from "react";

import { useSignIn } from "../api/auth.ts";
import { ProblemError } from "../api/problem.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Doorway } from "./Doorway.tsx";
import { PasswordInput } from "./PasswordInput.tsx";

/** Generic error message so failed logins never reveal whether the username or password was wrong. */
const refusedLogin = (error: unknown) =>
  error instanceof ProblemError && (error.status === 401 || error.status === 403);

export function SignInForm({ children }: { readonly children?: ReactNode }) {
  const signIn = useSignIn();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const refused = refusedLogin(signIn.error);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        signIn.mutate({ username: username.trim(), password });
      }}
    >
      <Field label="Username">
        {(id) => (
          <Input
            id={id}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoCorrect="off"
            required
            value={username}
            aria-invalid={refused || undefined}
            onChange={(event) => setUsername(event.target.value)}
          />
        )}
      </Field>
      <Field label="Password" error={refused ? "Invalid username or password." : null}>
        {(id, describedBy) => (
          <PasswordInput
            id={id}
            autoComplete="current-password"
            required
            value={password}
            aria-invalid={refused || undefined}
            aria-describedby={describedBy}
            onChange={(event) => setPassword(event.target.value)}
          />
        )}
      </Field>
      {refused ? null : <ProblemBanner error={signIn.error} />}
      <Button type="submit" variant="brand" size="lg" loading={signIn.isPending}>
        Sign in
      </Button>
      {children}
    </form>
  );
}

export function SignIn() {
  return (
    <Doorway title="Sign in">
      <SignInForm>
        <p className="text-center text-xs text-muted-foreground">
          Setting up a new node?{" "}
          <Link to={paths.bootstrap} className="text-foreground underline">
            Start setup
          </Link>
        </p>
      </SignInForm>
    </Doorway>
  );
}
