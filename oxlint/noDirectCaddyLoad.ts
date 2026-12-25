import { defineRule } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** Only `CaddyLoads` and `Caddy.test` may call Caddy's `/load` endpoint directly. */
const ALLOWED = /(?:^|\/)domains\/(?:CaddyLoads|Caddy\.test)\.ts$/u;

const CADDY_RECEIVER = /caddy/iu;

export const noDirectCaddyLoad = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Only domains/CaddyLoads.ts pushes a Caddy config with load().",
    },
  },
  create: (context) => {
    if (ALLOWED.test(posixFilename(context.physicalFilename))) {
      return {};
    }
    return {
      CallExpression(node) {
        const { callee } = node;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.property.type !== "Identifier" ||
          callee.property.name !== "load"
        ) {
          return;
        }
        const receiver =
          callee.object.type === "Identifier"
            ? callee.object.name
            : callee.object.type === "MemberExpression" &&
                !callee.object.computed &&
                callee.object.property.type === "Identifier"
              ? callee.object.property.name
              : undefined;
        if (receiver === undefined || !CADDY_RECEIVER.test(receiver)) return;
        context.report({
          node: callee,
          message:
            "Bump the desired gateway_revision and wake the Caddy sync (domains/CaddySync.ts) instead of calling Caddy load directly; it is the single, serialized caller.",
        });
      },
    };
  },
});
