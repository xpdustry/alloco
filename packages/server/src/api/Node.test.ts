import { Access, Catalog } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { NODE_IP, NODE_NAME } from "#catalog/TestCatalog.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { answersProblem, as, Created, harness, inviteBob, seed, signIn } from "./TestHttp.ts";

const decodeNode = as(Catalog.NodeIdentitySnapshot);

layer(TestStore.platform, { buildPerTest: true })("node identity", (it) => {
  describe("GET /v1/node", () => {
    it.effect("names the node and its public addresses to anyone signed in, a token too", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { second } = yield* seed(send, cookie, org);
          yield* inviteBob(send, cookie, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          const token = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie: bob,
            json: {
              name: "reader",
              grants: [{ scope: Access.unitScope(second.id), roleId: Access.VIEWER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));

          const expected = { name: NODE_NAME, addresses: [NODE_IP] };
          for (const who of [{ cookie }, { cookie: bob }, { bearer: token.secret }]) {
            const { node } = yield* send("/v1/node", who).pipe(
              Effect.flatMap((sent) => decodeNode(sent.json)),
            );
            assert.deepStrictEqual(node, expected);
          }
          yield* answersProblem(send("/v1/node"), 401);
        }),
      ),
    );
  });
});
