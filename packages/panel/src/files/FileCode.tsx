import { cn } from "../ui/cn.ts";
import { CodeArea } from "../ui/CodeArea.tsx";
import type { EditSteps } from "../ui/CodeMirrorEditor.tsx";
import type { CodeView } from "./FileMenu.tsx";

export function FileCode({
  path,
  text,
  view,
  templated = false,
  checking = false,
  onChange,
  onSteps,
}: {
  readonly path: string;
  readonly text: string;
  readonly view: CodeView;
  readonly templated?: boolean;
  /** Whether it may be changed is not known yet: the text already has the size it is typed in. */
  readonly checking?: boolean;
  readonly onChange?: ((text: string) => void) | undefined;
  readonly onSteps?: ((steps: EditSteps) => void) | undefined;
}) {
  return (
    <CodeArea
      key={path}
      label={`Contents of ${path}`}
      filename={path}
      templated={templated}
      wrap={view.wrap}
      flush
      ref={view.ref}
      className={cn(
        "file-text h-auto flex-1 resize-none",
        onChange === undefined && !checking && "file-text-read",
      )}
      text={text}
      readOnly={onChange === undefined}
      onChange={onChange ?? (() => undefined)}
      onSteps={onSteps}
    />
  );
}
