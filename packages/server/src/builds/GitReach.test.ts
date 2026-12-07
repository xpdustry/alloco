import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as GitReach from "./GitReach.ts";

const answering =
  (...found: ReadonlyArray<GitReach.Resolved>): GitReach.Lookup =>
  () =>
    Promise.resolve(found);

const v4 = (address: string): GitReach.Resolved => ({ address, family: 4 });
const v6 = (address: string): GitReach.Resolved => ({ address, family: 6 });

describe("builds/GitReach", () => {
  it("walls off the node's own, private, shared, link-local and multicast addresses", () => {
    assert.deepStrictEqual(
      Arr.map(
        [
          "127.0.0.1",
          "0.0.0.0",
          "10.1.2.3",
          "172.17.0.1",
          "192.168.1.10",
          "100.100.100.200",
          "169.254.169.254",
          "224.0.0.1",
          "255.255.255.255",
          "::1",
          "::",
          "fd00:ec2::254",
          "fe80::1",
          "::ffff:169.254.169.254",
          "not an address",
        ],
        GitReach.walledAddress,
      ),
      Arr.makeBy(15, () => true),
    );
    assert.deepStrictEqual(
      Arr.map(["140.82.121.3", "2606:50c0:8000::153", "8.8.8.8"], GitReach.walledAddress),
      [false, false, false],
    );
  });

  it.effect("pins every address a public host resolves to, on the URL's port", () =>
    Effect.gen(function* () {
      const github = yield* GitReach.reach(
        "https://github.com/acme/app",
        answering(v4("140.82.121.3"), v6("2606:50c0:8000::153")),
      );
      assert.deepStrictEqual(github, {
        resolve: "github.com:443:140.82.121.3,[2606:50c0:8000::153]",
      });
      const gitea = yield* GitReach.reach(
        "https://git.example.com:3000/acme/app",
        answering(v4("203.0.113.9")),
      );
      assert.deepStrictEqual(gitea, { resolve: "git.example.com:3000:203.0.113.9" });
    }),
  );

  it.effect("refuses a host any of whose addresses is walled, resolves to none, or fails", () =>
    Effect.gen(function* () {
      const metadata = yield* GitReach.reach(
        "https://169-254-169-254.sslip.io/x",
        answering(v4("140.82.121.3"), v4("169.254.169.254")),
      );
      assert.deepStrictEqual(metadata, {
        problem:
          "169-254-169-254.sslip.io resolves to 169.254.169.254, an address builds may not fetch from.",
      });
      const loopback = yield* GitReach.reach("https://localtest.me/x", answering(v6("::1")));
      assert.include("problem" in loopback ? loopback.problem : "", "resolves to ::1");
      const none = yield* GitReach.reach("https://empty.example.com/x", answering());
      assert.deepStrictEqual(none, { problem: "empty.example.com resolves to no address." });
      const missing = yield* GitReach.reach("https://nowhere.example.com/x", () =>
        Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" })),
      );
      assert.deepStrictEqual(missing, {
        problem: "nowhere.example.com could not be resolved (ENOTFOUND).",
      });
    }),
  );

  it.effect("refuses a host resolving to one of the node's own addresses", () =>
    Effect.gen(function* () {
      const own = ["203.0.113.10", "2001:db8::10"];
      const public4 = yield* GitReach.reach(
        "https://node.example.com/x",
        answering(v4("140.82.121.3"), v4("203.0.113.10")),
        own,
      );
      assert.deepStrictEqual(public4, {
        problem: "node.example.com resolves to 203.0.113.10, an address builds may not fetch from.",
      });
      const public6 = yield* GitReach.reach(
        "https://node.example.com/x",
        answering(v6("2001:0db8:0:0:0:0:0:10")),
        own,
      );
      assert.include("problem" in public6 ? public6.problem : "", "an address builds may not");
      const elsewhere = yield* GitReach.reach(
        "https://git.example.com/x",
        answering(v4("203.0.113.11")),
        own,
      );
      assert.deepStrictEqual(elsewhere, { resolve: "git.example.com:443:203.0.113.11" });
    }),
  );

  it("lists the addresses on this process's interfaces", () => {
    assert.include(GitReach.interfaceAddresses(), "127.0.0.1");
  });
});
