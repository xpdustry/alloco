import { useQuery } from "@tanstack/react-query";
import { useState, type RefObject } from "react";

import { useUnit } from "../api/catalog.ts";
import { variablesQuery } from "../api/variables.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import type { CodeHandle } from "../ui/CodeMirrorEditor.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/shadcn/command.tsx";
import { BuiltinValue } from "./BuiltinVariables.tsx";
import { useInherited } from "./inherited.ts";

function Choices({
  unit,
  insert,
}: {
  readonly unit: string;
  readonly insert: (key: string) => void;
}) {
  const owner = { kind: "unit", id: unit } as const;
  const variables = useQuery(variablesQuery(owner));
  const project = useUnit(unit).data?.unit.projectId;
  const inherited = useInherited(owner, project);
  return (
    <Command label="Insert variable">
      <CommandInput data-autofocus placeholder="Search variables…" />
      <CommandList>
        <Loaded query={variables}>
          {({ variables: own, builtins = [] }) => {
            const taken = new Set(own.map((variable) => variable.key));
            const custom = [
              ...own,
              ...inherited.variables.filter((variable) => !taken.has(variable.key)),
            ];
            const names = new Set(custom.map((variable) => variable.key));
            return (
              <>
                {!inherited.loading ? <CommandEmpty>No matching variables.</CommandEmpty> : null}
                <CommandGroup heading="Built-in variables">
                  {builtins
                    .filter((row) => !names.has(row.key))
                    .map((row) => (
                      <CommandItem
                        key={row.key}
                        value={row.key}
                        disabled={row.value === null && !row.overridden}
                        className="grid min-w-0 grid-cols-1 gap-0.5 py-2 text-xs data-[disabled=true]:opacity-80 md:flex md:justify-between md:gap-3 [&>svg]:hidden"
                        onSelect={() => insert(row.key)}
                      >
                        <code className="wrap-anywhere md:max-w-3/5 md:shrink-0">{row.key}</code>
                        <BuiltinValue row={row} picker />
                      </CommandItem>
                    ))}
                </CommandGroup>
                {custom.length > 0 ? (
                  <CommandGroup heading="Server and project variables">
                    {custom.map((variable) => (
                      <CommandItem
                        key={variable.key}
                        value={variable.key}
                        onSelect={() => insert(variable.key)}
                        className="text-xs [&>svg]:hidden"
                      >
                        <code className="min-w-0 wrap-anywhere">{variable.key}</code>
                        <span className="ml-auto flex shrink-0 items-center gap-2 text-muted-foreground">
                          {taken.has(variable.key) ? "Server" : "Project"}
                          {variable.kind === "secret" ? <Badge size="sm">Secret</Badge> : null}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
                {inherited.failure === null ? null : (
                  <ProblemBanner
                    error={inherited.failure.error}
                    title="Could not load project variables"
                    onRetry={inherited.failure.retry}
                  />
                )}
              </>
            );
          }}
        </Loaded>
      </CommandList>
    </Command>
  );
}

export function VariablePicker({
  ready,
  unit,
  editor,
  contents,
}: {
  readonly unit: string;
  readonly ready: boolean;
  readonly editor: RefObject<CodeHandle | null>;
  readonly contents: string;
}) {
  const [open, setOpen] = useState(false);
  const focusEditor = () => document.getElementById(contents) ?? true;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={!ready}
        className="text-xs pointer-coarse:min-h-10"
        onClick={() => setOpen(true)}
      >
        <Icon name="code" /> Variables
      </Button>
      <CommandDialog
        title="Insert variable"
        description="Insert a placeholder at the cursor. Alloco fills it before each start."
        open={open}
        onOpenChange={setOpen}
        focusAfterRotation={focusEditor}
        returnFocus={focusEditor}
      >
        {open ? (
          <Choices
            unit={unit}
            insert={(key) => {
              if (!editor.current) return;
              editor.current.insert(`{{${key}}}`);
              setOpen(false);
            }}
          />
        ) : null}
      </CommandDialog>
    </>
  );
}
