import { describe } from "vitest";

import { noIoInWriteTx } from "./noIoInWriteTx.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noIoInWriteTx);

describe("alloco/no-io-in-write-tx", () => {
  rule.invalid(
    "follows a captured and aliased effect",
    `
    function* make() {
      const engine = yield* Engine;
      const task = engine.ping;
      const work = task;
      return commits.commit(Effect.as(work, {result: null}));
    }`,
  );
  rule.invalid(
    "follows local helpers and wrappers",
    `
    const check = Effect.fn("check")(function* () { yield* (yield* Host).statPath(path); });
    function edit() { return check() }
    authorizer.run(p, action, targets, edit)`,
  );
  rule.invalid(
    "identifies imported service aliases and nested commits",
    `
    import { Authorizer as Auth } from "./Authorizer.ts";
    function* make() {
      const auth = yield* Auth;
      yield* auth.runSystem(p,action,targets,() => commits.commit(body));
    }`,
  );
  rule.invalid(
    "checks both runNeeding callbacks",
    `
    function* make() {
      const store = yield* BackupStore;
      const ips = yield* CloudflareIps;
      const dns = yield* CloudflareDns;
      yield* authorizer.runNeeding(p, () => Effect.all([store.get(key), ips.fetchRanges]), () => dns.list());
    }`,
    3,
  );
  rule.invalid(
    "checks record and step writes",
    `
    function* make() {
      const passwords = yield* Credentials;
      const broker = yield* ConsoleBroker;
      const web = yield* Discord;
      authorizer.record(p, () => passwords.hashPassword(value));
      context.commitStepData(broker.write(id, line));
      checkpoint.commit(web.call(url));
    }`,
    3,
  );
  rule.invalid(
    "checks submission and failure hooks",
    `
    const make = (routes: Caddy["Service"]) => ({
      beforeInsert: () => routes.load(),
      afterInsert: () => routes.read(),
      failed: () => routes.read(),
    })`,
    3,
  );
  rule.invalid(
    "resolves an aliased commit and a destructured method",
    `
    function* make() {
      const { readFile: read } = yield* Host;
      const persist = commits.commit;
      return persist(read(path));
    }`,
  );
  rule.invalid(
    "checks host and build probes behind service wrappers",
    `
    function* make() {
      const ports = yield* HostPorts;
      const networks = yield* ProjectNetworks;
      const build = yield* BuildKit;
      return commits.commit(Effect.all([ports.inUse,networks.list,build.usable,build.latest]));
    }`,
    3,
  );
  rule.valid(
    "allows unfenced properties",
    `
    function* make() {
      const engine = yield* Engine;
      const host = yield* Host;
      commits.commit(Effect.as(host.invalidateDiskUsageCache(id), {result:engine.installation}));
    }`,
  );
  rule.valid(
    "allows a returned post-commit update",
    `
    function* make() {
      const host = yield* Host;
      const update = host.statPath(path);
      commits.commit(Effect.succeed({result: null, hotUpdates:[update]}));
    }`,
  );
  rule.valid(
    "allows data already read, shadowed locals and unfenced methods",
    `
    function* make() {
      const engine = yield* Engine;
      const credentials = yield* Credentials;
      const data = enabled ? yield* engine.ping : false;
      commits.commit(Effect.map(credentials.digest(data), engine => engine.ping));
    }`,
  );
});
