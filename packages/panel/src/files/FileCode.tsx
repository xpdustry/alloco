import { cn } from "../ui/cn.ts";
import { CodeArea } from "../ui/CodeArea.tsx";

export function FileCode({
  path,
  text,
  templated = false,
  onChange,
}: {
  readonly path: string;
  readonly text: string;
  readonly templated?: boolean;
  readonly onChange?: ((text: string) => void) | undefined;
}) {
  return (
    <CodeArea
      key={path}
      label={`Contents of ${path}`}
      filename={path}
      templated={templated}
      className={cn(
        "h-auto flex-1 resize-none rounded-none border-0 focus-within:ring-1 focus-within:ring-inset",
        onChange === undefined
          ? "max-md:[&_.cm-editor]:text-sm! max-md:[&_.cm-scroller]:leading-5!"
          : "max-md:[&_.cm-editor]:text-base! max-md:[&_.cm-scroller]:leading-6!",
      )}
      text={text}
      readOnly={onChange === undefined}
      onChange={onChange ?? (() => undefined)}
    />
  );
}
