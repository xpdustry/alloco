import { useShell } from "../navigation/shell.ts";
import { CopyValue } from "../ui/CopyValue.tsx";

/** The desktop copies this under the title. A phone's header has no room for two targets there. */
export function IdRow({ id, what }: { readonly id: string; readonly what: string }) {
  if (useShell() !== "phone") return null;
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 px-4 text-sm">
      <span className="text-muted-foreground">{what}</span>
      <CopyValue text={id} what={what} long="unfold" />
    </div>
  );
}
