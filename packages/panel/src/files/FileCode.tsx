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
      className="h-96 rounded-none border-0 focus-within:ring-1 focus-within:ring-inset md:h-auto md:flex-1 md:resize-none"
      text={text}
      readOnly={onChange === undefined}
      onChange={onChange ?? (() => undefined)}
    />
  );
}
