import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { GrantChips } from "./GrantChips.tsx";
import { placesOf, type TokenGrant } from "./grants.ts";
import type { GrantDirectory } from "./useGrantDirectory.ts";

const directory: GrantDirectory = {
  places: placesOf(
    [{ id: "a", name: "Orchard" }],
    () => [],
    () => [],
    true,
  ),
  failure: null,
  roleName: () => "Operator",
  orgsLoading: false,
  rolesLoading: false,
  permissionsOfRole: () => undefined,
  rolesOn: () => [],
  settledUnder: () => true,
  placed: () => true,
  unplaced: null,
  orgs: [],
};

const summary = (grants: ReadonlyArray<TokenGrant>) =>
  renderToStaticMarkup(<GrantChips directory={directory} grants={grants} />);

it("distinguishes tokens with the same scope and grant count by the first permission they hold", () => {
  const token = (permission: "console.read" | "files.read") =>
    summary([
      { scope: "node", permission: "node.read" },
      { scope: "org:a", permission: "settings.read" },
      { scope: "org:a", permission },
    ]);
  expect(token("console.read")).toContain("View console and logs and 1 more");
  expect(token("files.read")).toContain("View and download files and backups and 1 more");
  expect(token("files.read")).toContain("Orchard");
});

it("keeps the role and any additional permission on the same scope visible", () => {
  expect(
    summary([
      { scope: "org:a", roleId: "role" },
      { scope: "org:a", permission: "settings.write" },
    ]),
  ).toContain("Operator + Edit settings");
});

it("says a token that follows its owner holds what they hold, not that it holds nothing", () => {
  const listed = renderToStaticMarkup(
    <GrantChips directory={directory} grants={[]} followsOwner />,
  );
  expect(listed).toContain("Same as your account");
  expect(listed).not.toContain("None");
  expect(summary([])).toContain("None");
});

it("keeps to two lines and counts the places beyond them", () => {
  const html = summary([
    { scope: "node", permission: "node.access" },
    { scope: "node", permission: "files.read" },
    { scope: "node", permission: "settings.read" },
    { scope: "org:a", permission: "settings.write" },
    { scope: "org:b", permission: "files.read" },
    { scope: "org:c", permission: "files.read" },
  ]);
  expect(html).toContain("View and download files and backups and 2 more");
  expect(html).toContain("+2 places");
  expect(html).not.toMatch(/\+\d+ more/u);
});

it("says a place held by its floor alone is seen, and leaves the floor out beside anything else", () => {
  expect(summary([{ scope: "org:a", permission: "status.read" }])).toContain("Sees this place");
  const beside = summary([
    { scope: "org:a", permission: "status.read" },
    { scope: "org:a", permission: "files.read" },
  ]);
  expect(beside).toContain("View and download files and backups");
  expect(beside).not.toContain("View status");
  expect(beside).not.toContain("1 more");
  const listed = renderToStaticMarkup(
    <GrantChips
      directory={directory}
      grants={[{ scope: "org:a", permission: "status.read" }]}
      all
    />,
  );
  expect(listed).toContain("Sees this place");
  expect(listed).not.toContain("View status");
  // The node is no place to see: its floor is every place's.
  const onNode: ReadonlyArray<TokenGrant> = [{ scope: "node", permission: "status.read" }];
  expect(summary(onNode)).toContain("View status everywhere");
  expect(summary(onNode)).not.toContain("Sees this place");
});

it("says a permission on a server as what it does there", () => {
  const shown = summary([
    { scope: "unit:unt_01kbx6z1yq8wqz3y3m2v9n4t5d", permission: "volumes.manage" },
  ]);
  expect(shown).toContain("Resize and mount its volumes");
  expect(shown).not.toContain("Create, resize and mount volumes");
});

it("names on a place only what works there, and leaves to a permission what it includes", () => {
  // As a token granted `config:write` on one server reads after the upgrade.
  const migrated = summary([
    { scope: "unit:u", permission: "settings.write" },
    { scope: "unit:u", permission: "servers.create" },
  ]);
  expect(migrated).toContain("Edit settings");
  expect(migrated).not.toContain("Create servers from recipes");
  expect(migrated).not.toContain("more");
  // A grant is a grant: one that does nothing there still shows the place.
  expect(summary([{ scope: "unit:u", permission: "servers.create" }])).toContain("Sees this place");
  // Granted below its reach, a permission still gives what of all it includes works there.
  expect(summary([{ scope: "unit:u", permission: "roles.manage" }])).toContain(
    "View members, roles and invites",
  );
  const exec = summary([
    { scope: "org:a", permission: "console.send" },
    { scope: "org:a", permission: "console.exec" },
    { scope: "org:a", permission: "files.write" },
    { scope: "org:a", permission: "settings.write" },
  ]);
  expect(exec).toContain("Run commands in the container");
  expect(exec).not.toContain("more");
});
