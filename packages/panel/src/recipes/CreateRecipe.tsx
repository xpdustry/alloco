import { useRef, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useCreateRecipe } from "../api/orgAdmin.ts";
import { navigate, paths, useLeaveGuard } from "../navigation/router.ts";
import { FormDialog } from "../org/FormDialog.tsx";
import { Button } from "../ui/Button.tsx";
import { CodeArea } from "../ui/CodeArea.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Field } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { copyYamlOf, creationOf, MAX_YAML, RECIPE_WRITE } from "./editor.ts";
import { ShareGroups } from "./ShareGroups.tsx";

function ImportYaml({
  onRead,
  empty,
}: {
  readonly onRead: (text: string) => void;
  readonly empty: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const read = async (file: File) => {
    setError(null);
    if (file.size > MAX_YAML) {
      setError("Choose a YAML file of 256 KiB or less.");
      return;
    }
    try {
      const text = await file.text();
      if (text.trim() === "") {
        setError("This file is empty.");
        return;
      }
      onRead(text);
    } catch {
      setError("Could not read this file.");
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        aria-label="Recipe file"
        hidden
        type="file"
        accept=".yaml,.yml"
        ref={input}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void read(file);
        }}
      />
      <Button
        size="sm"
        type="button"
        className="pointer-coarse:h-10"
        onClick={() => input.current?.click()}
      >
        <Icon name="upload" />
        Open YAML file
      </Button>
      {error ? (
        <span role="alert" className="text-xs text-destructive-foreground">
          {error}
        </span>
      ) : empty ? (
        <span className="text-xs text-muted-foreground">Or paste a recipe below.</span>
      ) : null}
    </div>
  );
}

export function CreateRecipeDialog({
  source: live,
  onClose,
}: {
  readonly source: Schemas["Recipe"] | null;
  readonly onClose: () => void;
}) {
  const gate = useCapability(RECIPE_WRITE);
  const create = useCreateRecipe();
  const [source] = useState(live);
  const [original] = useState(() => (source ? copyYamlOf(source) : ""));
  const [replacement, setReplacement] = useState<string | null>(null);
  const [yaml, setYaml] = useState(original);
  const current = useRef(yaml);
  const changeYaml = (next: string) => {
    current.current = next;
    setYaml(next);
  };
  const dirty = yaml !== original;
  const leave = useLeaveGuard(dirty);
  const [confirm, setConfirm] = useState(false);
  const draft = creationOf(yaml, source?.slug);
  const close = () => (dirty ? setConfirm(true) : onClose());
  return (
    <FormDialog
      side="wide"
      title={source ? `Duplicate ${source.name}` : "New recipe"}
      description={
        source
          ? `Copy of revision ${source.latestRevision.number}. Review the new name and slug before saving.`
          : "Alloco reads the initial name and slug from the YAML."
      }
      gate={gate}
      submitLabel={source ? "Create copy" : "Add recipe"}
      pending={create.isPending}
      ready={typeof draft !== "string"}
      error={create.error}
      onSubmit={() => {
        if (typeof draft === "string") return;
        create.mutate(source ? { ...draft, shareGroups: source.shareGroups } : draft, {
          onSuccess: (made) => {
            leave.release();
            onClose();
            if (made !== undefined) navigate(paths.recipe(made.id));
          },
        });
      }}
      onClose={close}
    >
      {source ? (
        source.shareGroups.length ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            Copied share groups <ShareGroups groups={source.shareGroups} />
          </div>
        ) : null
      ) : (
        <ImportYaml
          empty={!yaml}
          onRead={(text) => (current.current ? setReplacement(text) : changeYaml(text))}
        />
      )}
      {replacement ? (
        <ConfirmDialog
          title="Replace this draft?"
          pending={false}
          confirmLabel="Replace draft"
          cancelLabel="Keep editing"
          onClose={() => setReplacement(null)}
          onConfirm={() => {
            changeYaml(replacement);
            setReplacement(null);
          }}
        >
          Opening this file replaces the YAML in the editor.
        </ConfirmDialog>
      ) : null}
      <Field
        label="Recipe YAML"
        error={(dirty || source !== null) && typeof draft === "string" ? draft : null}
      >
        {(id, hint) => (
          <CodeArea
            id={id}
            describedBy={hint}
            label="Recipe YAML"
            filename="recipe.yaml"
            className="h-80 sm:h-96"
            text={yaml}
            readOnly={create.isPending}
            onChange={changeYaml}
          />
        )}
      </Field>
      {typeof draft !== "string" ? (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm wrap-anywhere">
          <span className="font-medium">{draft.name}</span>
          <span className="font-mono text-xs text-muted-foreground">{draft.slug}</span>
        </div>
      ) : null}
      {confirm || leave.asking ? (
        <ConfirmDialog
          title="Discard this recipe?"
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          pending={create.isPending}
          onClose={() => {
            setConfirm(false);
            leave.keep();
          }}
          onConfirm={() => {
            leave.discard();
            onClose();
          }}
        >
          Your new recipe has not been saved.
        </ConfirmDialog>
      ) : null}
    </FormDialog>
  );
}
