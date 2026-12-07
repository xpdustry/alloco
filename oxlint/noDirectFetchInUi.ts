import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** Panel API client and event stream directory; all other UI code must go through it. */
const API_FOLDER = /(?:^|\/)src\/api\//u;

const GLOBAL_OBJECTS = new Set(["globalThis", "self", "window"]);

const TRANSPORTS = new Set(["EventSource", "WebSocket", "XMLHttpRequest"]);

const globalName = (node: ESTree.Node): string | undefined => {
  if (node.type === "Identifier") return node.name;
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    GLOBAL_OBJECTS.has(node.object.name) &&
    node.property.type === "Identifier"
  ) {
    return node.property.name;
  }
  return undefined;
};

const MESSAGE = (what: string) =>
  `Do not call ${what} from the panel UI: go through the typed client and query hooks in src/api/, so every request is typed from /v1 and shares one event stream.`;

export const noDirectFetchInUi = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Panel code outside src/api/ never calls fetch or opens an EventSource, WebSocket or XMLHttpRequest.",
    },
  },
  create: (context) => {
    if (API_FOLDER.test(posixFilename(context.physicalFilename))) {
      return {};
    }
    return {
      CallExpression(node) {
        if (globalName(node.callee) === "fetch") {
          context.report({ node: node.callee, message: MESSAGE("fetch()") });
        }
      },
      NewExpression(node) {
        const name = globalName(node.callee);
        if (name !== undefined && TRANSPORTS.has(name)) {
          context.report({ node: node.callee, message: MESSAGE(`new ${name}()`) });
        }
      },
    };
  },
});
