import { useQuery } from "@tanstack/react-query";
import { Building2, Check, Plus } from "lucide-react";
import type { ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery } from "../api/catalog.ts";
import { answered, type RemoteData, remoteOf } from "../api/remote.ts";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "../ui/shadcn/dropdown-menu.tsx";
import { OrgMark } from "./OrgMark.tsx";
import { navigate, paths } from "./router.ts";
import { useShellDialog } from "./ShellDialogs.tsx";

const PLACEHOLDERS = {
  loading: "Loading…",
  failed: "Organisations unavailable",
  empty: "No organisation",
  loaded: "No organisation",
} as const satisfies Readonly<Record<RemoteData<unknown>["state"], string>>;

const useOrgs = () => remoteOf(useQuery(orgsQuery), (data) => data.organisations);

/** What the switcher's button shows: the organisation on screen, or why there is none. */
export const useShownOrgMark = (
  org: string | null,
): { readonly name: string; readonly mark: ReactNode } => {
  const read = useOrgs();
  const current = answered(read) ? read.data.find((each) => each.id === org) : undefined;
  if (current !== undefined)
    return { name: current.name, mark: <OrgMark id={current.id} name={current.name} /> };
  return {
    name: PLACEHOLDERS[read.state],
    mark: (
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted">
        <Building2 className="size-4" />
      </span>
    ),
  };
};

/** False once the switcher would hold nothing: someone in no organisation who may not make one. */
export const useHasOrgChoices = () => {
  const read = useOrgs();
  const create = useCapability({ action: "org.create", targets: {} });
  return !answered(read) || read.data.length > 0 || create.allowed;
};

/** The switcher's menu: every organisation the person sees, the page of all of them, and a new one. */
export function OrgChoices({ org }: { readonly org: string | null }) {
  const read = useOrgs();
  const create = useCapability({ action: "org.create", targets: {} });
  const openDialog = useShellDialog();
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel>Organisations</DropdownMenuLabel>
        {(answered(read) ? read.data : []).map((each) => (
          <DropdownMenuItem
            key={each.id}
            role="menuitemradio"
            aria-checked={each.id === org}
            onClick={() => navigate(paths.home(each.id))}
          >
            <OrgMark id={each.id} name={each.name} size="sm" />
            <span className="truncate">{each.name}</span>
            {each.id === org ? <Check className="ml-auto" /> : null}
          </DropdownMenuItem>
        ))}
        {read.state === "failed" ? (
          <DropdownMenuItem onClick={read.retry}>Retry loading organisations</DropdownMenuItem>
        ) : null}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => navigate(paths.orgs)}>
        <Building2 />
        All organisations
      </DropdownMenuItem>
      {create.allowed ? (
        <DropdownMenuItem onClick={() => openDialog({ kind: "new-org" })}>
          <Plus />
          New organisation
        </DropdownMenuItem>
      ) : null}
    </>
  );
}
