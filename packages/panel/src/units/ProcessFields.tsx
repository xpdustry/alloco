import { Advanced } from "../projects/Advanced.tsx";
import { DEFAULT_OWNER } from "../projects/volumeCap.ts";
import { Callout } from "../ui/Callout.tsx";
import { Checkbox, Field, Input, Textarea } from "../ui/Field.tsx";
import { ValueList } from "../ui/ValueList.tsx";
import { filled, firstOf } from "../ui/valueRows.ts";
import {
  CAPABILITIES,
  CAPABILITY_ORDER,
  capabilitiesIn,
  scratchProblems,
  startsAsRoot,
  userIn,
  type Capability,
  type ProcessText,
} from "./processText.ts";

const ARGS_HINT = "One argument per line. Leave blank to use the image default.";

export function TextArgs({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field label={label} className="sm:col-span-3" hint={ARGS_HINT}>
      {(id, describedBy) => (
        <Textarea
          autoCapitalize="off"
          autoCorrect="off"
          id={id}
          rows={3}
          spellCheck={false}
          className="font-mono"
          aria-describedby={describedBy}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

export type PatchProcessText = (patch: Partial<ProcessText>) => void;

const summaryOf = (text: ProcessText) => {
  const capabilities = capabilitiesIn(text.capAdd);
  const parts = [
    text.user.trim() === "" ? "image default user" : `UID ${text.user.trim()}`,
    ...(text.entrypoint.trim() === "" ? [] : ["entrypoint"]),
    ...(text.workingDir.trim() === "" ? [] : [text.workingDir.trim()]),
    ...(filled(text.tmpfs).length === 0 ? [] : ["scratch paths"]),
    ...(text.shmMiB.trim() === "" ? [] : [`${text.shmMiB.trim()} MiB shm`]),
    ...(capabilities.length === 0 ? [] : [capabilities.join(" ")]),
    ...(text.console ? ["console"] : []),
  ];
  return parts.join(", ");
};

/** A non-default setting is shown open, so an edit never hides what the process runs with. */
export const customized = (text: ProcessText) => summaryOf(text) !== "image default user";

function Capabilities({
  picked,
  root,
  onChange,
}: {
  readonly picked: ReadonlyArray<Capability>;
  /** Whether the process starts as root, the only way they take effect. */
  readonly root: boolean;
  readonly onChange: (picked: ReadonlyArray<Capability>) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2 sm:col-span-3">
      <legend className="mb-1.5 text-xs text-muted-foreground">Added capabilities</legend>
      <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
        {CAPABILITY_ORDER.map((capability) => (
          <Checkbox
            key={capability}
            className="items-start"
            label={
              <span className="flex min-w-0 flex-col">
                <span className="font-mono text-xs">{capability}</span>
                <span className="text-xs text-muted-foreground">{CAPABILITIES[capability]}</span>
              </span>
            }
            checked={picked.includes(capability)}
            onCheckedChange={(checked) =>
              onChange(
                checked
                  ? capabilitiesIn([...picked, capability])
                  : picked.filter((each) => each !== capability),
              )
            }
          />
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Only a process that starts as root holds them, so set Run as to 0: left blank, a root image
        runs as {DEFAULT_OWNER}:{DEFAULT_OWNER}. Images that start as root and drop to their own
        user, like nextcloud or linuxserver/*, need CHOWN, SETUID and SETGID.
      </p>
      {picked.length > 0 && !root ? (
        <Callout inline tone="warning">
          Run as is not 0, so the capabilities ticked grant nothing.
        </Callout>
      ) : null}
    </fieldset>
  );
}

/** Everything a process runs with past its image and command, folded under "Advanced". */
export function ProcessAdvanced({
  text,
  patch,
  defaultOpen = false,
}: {
  readonly text: ProcessText;
  readonly patch: PatchProcessText;
  readonly defaultOpen?: boolean;
}) {
  const badUser = text.user.trim() !== "" && userIn(text.user) === null;
  const scratch = scratchProblems(text.tmpfs);
  return (
    <Advanced
      invalid={badUser || firstOf(scratch) !== null}
      className="sm:col-span-3"
      summary={summaryOf(text)}
      defaultOpen={defaultOpen}
    >
      <TextArgs
        label="Entrypoint"
        value={text.entrypoint}
        onChange={(value) => patch({ entrypoint: value })}
      />
      <Field label="Working directory" className="sm:col-span-2">
        {(id) => (
          <Input
            autoCapitalize="off"
            autoCorrect="off"
            id={id}
            className="font-mono"
            placeholder="Image default"
            value={text.workingDir}
            onChange={(event) => patch({ workingDir: event.target.value })}
          />
        )}
      </Field>
      <Field
        label="Run as UID / GID"
        error={badUser ? "Enter a whole UID (0 or higher), or UID:GID." : null}
        hint={`Leave blank to use the image's default user, or ${DEFAULT_OWNER}:${DEFAULT_OWNER} if none is set or it defaults to root.`}
      >
        {(id, hint) => (
          <Input
            autoCapitalize="off"
            autoCorrect="off"
            id={id}
            placeholder="Auto (from image)"
            aria-describedby={hint}
            aria-invalid={badUser || undefined}
            value={text.user}
            onChange={(event) => patch({ user: event.target.value })}
          />
        )}
      </Field>
      <Field
        label="Writable scratch paths"
        className="sm:col-span-3"
        hint="The root filesystem is read-only. /tmp, /run and /var/tmp are writable already."
      >
        {(id, hint) => (
          <ValueList
            id={id}
            aria-describedby={hint}
            label="Writable scratch paths"
            noun="scratch path"
            placeholder="/var/cache/app"
            values={text.tmpfs}
            problems={scratch}
            onChange={(tmpfs) => patch({ tmpfs })}
          />
        )}
      </Field>
      <Field
        label="Shared memory (/dev/shm, MiB)"
        className="sm:col-span-3"
        hint="Leave blank for a quarter of the memory limit, at least 64 MiB. It counts against the memory limit."
      >
        {(id, hint) => (
          <Input
            autoCapitalize="off"
            autoCorrect="off"
            id={id}
            type="number"
            min="1"
            step="1"
            className="sm:max-w-48"
            placeholder="Default"
            aria-describedby={hint}
            value={text.shmMiB}
            onChange={(event) => patch({ shmMiB: event.target.value })}
          />
        )}
      </Field>
      <Capabilities
        picked={text.capAdd}
        root={startsAsRoot(text)}
        onChange={(capAdd) => patch({ capAdd })}
      />
      <Checkbox
        className="sm:col-span-3"
        label="Attach interactive console (accepts commands from the panel)"
        checked={text.console}
        onCheckedChange={(console) => patch({ console })}
      />
    </Advanced>
  );
}
