import { EmptyState } from "../ui/EmptyState.tsx";
import { Link } from "./Link.tsx";

export function Gone({
  what,
  name,
  back,
}: {
  readonly what: string;
  readonly name: string | undefined;
  readonly back: { readonly to: string; readonly label: string };
}) {
  return (
    <EmptyState
      icon="alert"
      title={name === undefined ? `${what} not found` : `${name} is no longer available`}
      className="py-24"
      action={
        <Link to={back.to} className="text-sm underline">
          {back.label}
        </Link>
      }
    >
      It was deleted, or your access to it was removed.
    </EmptyState>
  );
}
