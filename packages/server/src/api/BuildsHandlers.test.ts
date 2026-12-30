import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";

import { BuildKit } from "#builds/BuildKit.ts";
import { FakeBuildKitControl } from "#builds/FakeBuildKit.ts";
import { REPOSITORY } from "#builds/TestBuilds.ts";
import * as TestStore from "#store/TestStore.ts";

import { answersProblem, inviteBob, refused, signIn, withSeed } from "./TestHttp.ts";

const SOURCE = { repository: REPOSITORY, ref: "main" };

layer(TestStore.platform, { buildPerTest: true })("build routes", (it) => {
  it.effect(
    "checks a build's source, then refuses it on a node without BuildKit",
    withSeed(function* ({ send, cookie, project }, { org }) {
      const create = (json: object) =>
        send.post(`/api/projects/${project.id}/builds`, cookie, json);

      yield* (yield* FakeBuildKitControl).setProbe({
        usable: false,
        detail: "No BuildKit in this test.",
      });
      yield* (yield* BuildKit).probe;
      const disabled = yield* refused(create(SOURCE), 409);
      assert.strictEqual(disabled.code, "builds_disabled");
      const internal = yield* refused(
        create({ repository: "https://10.0.0.1/acme/app", ref: "main" }),
        422,
      );
      assert.strictEqual(internal.code, "invalid_build_source");
      const stranger = yield* refused(
        create({ ...SOURCE, integrationId: `int_${"0".repeat(26)}` }),
        422,
      );
      assert.strictEqual(stranger.code, "invalid_build_source");
      yield* answersProblem(create({ repository: "http://github.com/acme/app", ref: "main" }), 400);
      yield* answersProblem(create({ ...SOURCE, context: "../up" }), 400);
      yield* answersProblem(create({ ...SOURCE, dockerfile: "x\n/../../../../etc/passwd" }), 400);

      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.post(`/api/projects/${project.id}/builds`, bob, SOURCE), 403);
    }),
  );
});
