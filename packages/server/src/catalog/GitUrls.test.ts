import { assert, it } from "@effect/vitest";

import * as GitUrls from "./GitUrls.ts";

const urlOf = (input: string) => {
  const checked = GitUrls.canonical(input);
  return "url" in checked ? checked.url : null;
};

it("spells one URL one way: lowercase host, no default port, no trailing slash", () => {
  const spelled = {
    " https://Git.Example.com:443/team/app.git/ ": "https://git.example.com/team/app.git",
    "https://git.example.com:8443/team": "https://git.example.com:8443/team",
    "https://git.example.com": "https://git.example.com",
  };
  for (const [input, url] of Object.entries(spelled)) assert.strictEqual(urlOf(input), url);
});

it("refuses what a fetch would resolve somewhere else than it reads", () => {
  for (const input of [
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
  ]) {
    assert.isNull(urlOf(input), input);
  }
});

it("puts a URL under a prefix only segment by segment, on the same origin", () => {
  const within = (url: string) => GitUrls.within(url, "https://git.example.com/team");
  assert.isTrue(within("https://git.example.com/team"));
  assert.isTrue(within("https://git.example.com/team/app"));
  assert.isFalse(within("https://git.example.com/team-evil/app"));
  assert.isFalse(within("https://git.example.com:8443/team/app"));
  assert.isFalse(within("https://git.example.com.evil.net/team/app"));
});
