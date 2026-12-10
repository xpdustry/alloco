/**
 * `Engine.exec` over Docker, in a hardened server container running as uid 1000: output split by
 * stream, the exit code read back, a stopped container refused, and `UnitExec.KILL_SCRIPT`
 * ending a command by its marker, and confirming it, while the container's own process keeps
 * running and its init reaps what the kill orphaned.
 */
import { Ownership } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Engine from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import type { ContainerId, ExecSpec } from "#engine/Objects.ts";
import * as UnitExec from "#lifecycle/UnitExec.ts";

import * as Lab from "./Lab.ts";

const INSTALLATION = "exec-lab";
const MiB = 1024 * 1024;
const decoder = new TextDecoder();
/**
 * How many sleeps run, and how many processes are zombies, as `sleeps zombies`, once that reads
 * `1 0` or 3 seconds passed: the init reaps an orphan soon after the kill, not at once.
 */
const CENSUS = `census() { echo $(pgrep sleep | wc -l) $(grep -l '^State:.*Z' /proc/[0-9]*/status 2>/dev/null | wc -l); }
for i in $(seq 30); do [ "$(census)" = "1 0" ] && break; sleep 0.1; done
census`;

const cleanUp = Effect.gen(function* () {
  const listed = yield* Lab.docker([
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${Label.installation}=${INSTALLATION}`,
  ]);
  const ids = Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty);
  if (ids.length > 0) yield* Lab.docker(["rm", "--force", ...ids]);
}).pipe(Effect.orDie);

const server = Effect.gen(function* () {
  const engine = yield* Engine.Engine;
  const image = yield* Lab.imageId("alpine:3.21");
  const id = yield* engine.createContainer({
    name: "alloco-exec-lab",
    kind: "server",
    labels: { [Label.installation]: INSTALLATION },
    image,
    user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    entrypoint: ["sleep", "infinity"],
    resources: { cpuMillis: 250, memoryBytes: 64 * MiB },
    network: { mode: "none" },
  });
  yield* engine.startContainer(id);
  return id;
});

/** Runs `spec` to the end of its output: what each stream printed, then its exit code. */
const run = (id: ContainerId, spec: ExecSpec) =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = yield* Engine.Engine;
      const session = yield* engine.exec(id, spec);
      const chunks = yield* Stream.runCollect(session.output);
      const text = (stream: "stdout" | "stderr") =>
        Arr.join(
          Arr.map(
            Arr.filter(chunks, (chunk) => chunk.stream === stream),
            (chunk) => decoder.decode(chunk.chunk),
          ),
          "",
        );
      return { stdout: text("stdout"), stderr: text("stderr"), state: yield* session.inspect };
    }),
  );

const engine = Layer.unwrap(
  Effect.map(Lab.settings, ({ socket }) =>
    Engine.layer({ installation: INSTALLATION, socketPath: socket }),
  ),
);

layer(engine, { excludeTestServices: true })("engine exec: Docker", (it) => {
  it.effect(
    "runs a command as the container's user, splitting its streams and reading its exit code",
    () =>
      Effect.gen(function* () {
        yield* cleanUp;
        const id = yield* server;
        const ran = yield* run(id, {
          cmd: ["sh", "-c", 'echo "out $GREETING"; echo err >&2; id -u; pwd; exit 3'],
          env: ["GREETING=hi"],
          workingDir: "/tmp",
        });
        assert.strictEqual(ran.stdout, "out hi\n1000\n/tmp\n");
        assert.strictEqual(ran.stderr, "err\n");
        assert.include(ran.state, { running: false, exitCode: 3 });
        assert.isAbove(ran.state.pid ?? 0, 0, "Docker reports the PID it started");
      }).pipe(Effect.ensuring(cleanUp)),
  );

  it.effect("kills a marked command and what it started, leaving the container running", () =>
    Effect.gen(function* () {
      yield* cleanUp;
      const engine = yield* Engine.Engine;
      const id = yield* server;
      const marker = "lab-marker";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* engine.exec(id, {
            cmd: ["sh", "-c", "sleep 300 & sleep 300"],
            env: [`${UnitExec.MARKER}=${marker}`],
          });
          // Docker answers the start before it starts the command: kill once it has a process.
          const before = yield* Lab.eventually(
            Effect.filterOrFail(session.inspect, (state) => state.pid !== null),
            { within: "5 seconds", every: "50 millis" },
          );
          assert.strictEqual(before.running, true);
          const killer = yield* run(id, {
            cmd: ["/bin/sh", "-c", UnitExec.KILL_SCRIPT, "sh", marker],
          });
          assert.include(killer.state, { running: false, exitCode: 0 });
          yield* Stream.runDrain(session.output).pipe(Effect.timeout("10 seconds"));
          const after = yield* session.inspect;
          assert.strictEqual(after.running, false);
        }),
      );
      const census = yield* run(id, { cmd: ["sh", "-c", CENSUS] });
      assert.strictEqual(
        census.stdout,
        "1 0\n",
        "only the container's own sleep, and no zombie, is left",
      );
      const inspected = yield* engine.inspectContainer(id);
      assert.strictEqual(inspected.state.running, true);
    }).pipe(Effect.ensuring(cleanUp)),
  );

  it.effect("refuses a stopped container", () =>
    Effect.gen(function* () {
      yield* cleanUp;
      const engine = yield* Engine.Engine;
      const id = yield* server;
      yield* engine.stopContainer(id, { timeoutSeconds: 1 });
      const refused = yield* Effect.exit(run(id, { cmd: ["true"] }));
      assert.isTrue(Exit.isFailure(refused));
      if (Exit.isFailure(refused)) {
        assert.include(String(refused.cause), "EngineConflict");
      }
    }).pipe(Effect.ensuring(cleanUp)),
  );
});
