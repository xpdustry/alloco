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
  levelsOfRole: () => undefined,
  rolesOn: () => [],
  settledUnder: () => true,
  orgs: [],
};

const summary = (grants: ReadonlyArray<TokenGrant>) =>
  renderToStaticMarkup(<GrantChips directory={directory} grants={grants} />);

it("distinguishes tokens with the same scope and grant count by their strongest category", () => {
  const token = (level: "read" | "full") =>
    summary([
      { scope: "node", category: "node", level: "read" },
      { scope: "org:a", category: "data", level: "read" },
      { scope: "org:a", category: "config", level },
    ]);
  expect(token("read")).toContain("Data read +1");
  expect(token("full")).toContain("Config full +1");
  expect(token("full")).toContain("Orchard");
});

it("keeps the role and any additional category on the same scope visible", () => {
  expect(
    summary([
      { scope: "org:a", roleId: "role" },
      { scope: "org:a", category: "config", level: "write" },
    ]),
  ).toContain("Operator + Config write");
});

it("says a token that follows its owner holds what they hold, not that it holds nothing", () => {
  const listed = renderToStaticMarkup(
    <GrantChips directory={directory} grants={[]} followsOwner />,
  );
  expect(listed).toContain("Same as your account");
  expect(listed).not.toContain("None");
  expect(summary([])).toContain("None");
});
