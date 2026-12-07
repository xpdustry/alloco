import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import * as GitUrls from "./GitUrls.ts";

const urlOf = (input: string) => {
  const checked = GitUrls.canonical(input);
  return "url" in checked ? checked.url : null;
};

describe("catalog/GitUrls", () => {
  it("spells one URL one way: lowercase host, no default port, no trailing slash", () => {
    assert.deepStrictEqual(
      Arr.map(
        [
          " https://Git.Example.com:443/team/app.git/ ",
          "https://git.example.com:8443/team",
          "https://git.example.com",
        ],
        urlOf,
      ),
      [
        "https://git.example.com/team/app.git",
        "https://git.example.com:8443/team",
        "https://git.example.com",
      ],
    );
  });

  it("refuses what a fetch would resolve somewhere else than it reads", () => {
    const refused = [
      "http://git.example.com/team",
      "https://bot:token@git.example.com/team",
      "https://git.example.com/team?x=1",
      "https://git.example.com/team?",
      "https://git.example.com/team#main",
      "https://git.example.com/team/../other",
      "https://git.example.com/team/./app",
      "https://git.example.com/team/%2e%2E/other",
      "https://git.example.com/team\\..\\other",
      "https://git.example.com/team/app%2F..%2Fother",
      "https://git.example.com/team/app%5Cother",
      "https://192.168.1.10/team",
      "https://*.example.com/team",
      "git.example.com/team",
    ];
    assert.deepStrictEqual(
      Arr.map(refused, urlOf),
      Arr.map(refused, () => null),
    );
  });

  it("puts a URL under a prefix only segment by segment, on the same origin", () => {
    const prefix = "https://git.example.com/team";
    assert.deepStrictEqual(
      Arr.map(
        [
          "https://git.example.com/team",
          "https://git.example.com/team/app",
          "https://git.example.com/team-evil/app",
          "https://git.example.com:8443/team/app",
          "https://git.example.com.evil.net/team/app",
        ],
        (url) => GitUrls.within(url, prefix),
      ),
      [true, true, false, false, false],
    );
  });
});
