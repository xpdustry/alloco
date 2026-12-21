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
  expect(token("files.read")).toContain("View files and backups and 1 more");
  expect(token("files.read")).toContain("Orchard");
});

it("keeps the role and any additional permission on the same scope visible", () => {
  expect(
    summary([
      { scope: "org:a", roleId: "role" },
      { scope: "org:a", permission: "settings.write" },
    ]),
  ).toContain("Operator + Edit settings and secrets");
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
  expect(html).toContain("View files and backups and 2 more");
  expect(html).toContain("+2 places");
  expect(html).not.toMatch(/\+\d+ more/u);
});

it("says a place held by its floor alone is seen, and leaves the floor out beside anything else", () => {
  expect(summary([{ scope: "org:a", permission: "power.read" }])).toContain("Sees this place");
  const beside = summary([
    { scope: "org:a", permission: "network.read" },
    { scope: "org:a", permission: "files.read" },
  ]);
  expect(beside).toContain("View files and backups");
  expect(beside).not.toContain("View addresses");
  expect(beside).not.toContain("1 more");
  const listed = renderToStaticMarkup(
    <GrantChips
      directory={directory}
      grants={[{ scope: "org:a", permission: "network.read" }]}
      all
    />,
  );
  expect(listed).toContain("Sees this place");
  expect(listed).not.toContain("View addresses");
});

it("says a permission on a server as what it does there", () => {
  const shown = summary([
    { scope: "unit:unt_01kbx6z1yq8wqz3y3m2v9n4t5d", permission: "volumes.manage" },
  ]);
  expect(shown).toContain("Resize and mount its volumes");
  expect(shown).not.toContain("Create, resize and mount volumes");
});
