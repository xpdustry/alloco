import { defineRule } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** Only `CaddySync` and `Caddy.test` may call Caddy's `/load` endpoint directly. */
const ALLOWED = /(?:^|\/)gateway\/(?:CaddySync|Caddy\.test)\.ts$/u;

const CADDY_RECEIVER = /caddy/iu;

export const noDirectCaddyLoad = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Only gateway/CaddySync.ts pushes a Caddy config with load().",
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
            "Bump the desired gateway_revision and wake the Caddy sync (gateway/CaddySync.ts) instead of calling Caddy load directly; it is the single, serialized caller.",
        });
      },
    };
  },
});
