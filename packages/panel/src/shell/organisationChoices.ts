import type { Access, Ids } from "@alloco/contract";

import { paths } from "../navigation/routes.ts";
import type { MenuEntry } from "../ui/Menu.ts";

const NEW = "new";

export const organisationEntries = (
  organisations: ReadonlyArray<Access.Organisation>,
  current: Ids.OrgId | null,
  canCreate: boolean,
): ReadonlyArray<MenuEntry> => [
  ...organisations.map(({ id, name }, at) => ({
    value: paths.home(id),
    label: name,
    mark: { organisation: { id, name } },
    checked: id === current,
    ...(at === 0 ? { heading: "Organisations" } : {}),
  })),
  {
    value: paths.organisations,
    label: "All organisations",
    icon: "building",
    separated: organisations.length > 0,
  },
  ...(canCreate ? [{ value: NEW, label: "New organisation", icon: "plus" } as const] : []),
];

/** Where a picked entry leads, or null for the dialog that makes an organisation. */
export const pickedOrganisation = (value: string) => (value === NEW ? null : value);
