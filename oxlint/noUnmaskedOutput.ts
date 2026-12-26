import { defineRule, type Visitor } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** The one module that turns output into `MaskedBytes` and `MaskedText`. */
const MASKING = /(?:^|\/)engine\/Masking\.ts$/u;
const TEST = /(?:\.test\.ts|\/(?:Test|Fake)[A-Z]\w*\.ts)$/u;
/** They write lines of their own next to a build's. */
const OWN_TEXT = /(?:^|\/)builds\/Build(?:Steps|Kit)\.ts$/u;
/** `Consoles` masks what processes print. `LiveHost` reads the images that builds make. */
const FIFO_READERS = /(?:^|\/)(?:containerd\/Consoles|host\/LiveHost)\.ts$/u;

const BRANDS = new Set(["MaskedBytes", "MaskedText"]);

const isNode = (value: unknown): value is { readonly type: string } =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const namesBrand = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(namesBrand)
    : isNode(node) &&
      ((node.type === "Identifier" &&
        "name" in node &&
        typeof node.name === "string" &&
        BRANDS.has(node.name)) ||
        Object.entries(node).some(([key, child]) => key !== "parent" && namesBrand(child)));

export const noUnmaskedOutput = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Output of processes is only stored or sent after engine/Masking.ts masked it.",
    },
  },
  create: (context): Visitor => {
    const filename = posixFilename(context.physicalFilename);
    if (MASKING.test(filename) || TEST.test(filename)) return {};
    return {
      CallExpression(node) {
        const { callee } = node;
        const name =
          callee.type === "Identifier"
            ? callee.name
            : callee.type === "MemberExpression" && callee.property.type === "Identifier"
              ? callee.property.name
              : undefined;
        if (name === "ownText" && !OWN_TEXT.test(filename)) {
          context.report({
            node,
            message:
              "ownText is for lines that alloco writes into a build's output. Mask anything else.",
          });
        }
        const isMinted =
          (name === "make" && callee.type === "MemberExpression" && namesBrand(callee.object)) ||
          (name === "nominal" && namesBrand(node.typeArguments));
        if (isMinted) {
          context.report({
            node,
            message:
              "This says that output is masked without masking it. Use a Masker or Mask.text from engine/Masking.ts.",
          });
        }
        const isFifo =
          callee.type === "MemberExpression" &&
          callee.object.type === "Identifier" &&
          callee.object.name === "Fifo";
        if (name === "reader" && isFifo && !FIFO_READERS.test(filename)) {
          context.report({
            node,
            message:
              "Only containerd/Consoles.ts reads what a process prints, as it masks the secrets in it.",
          });
        }
      },
    };
  },
});
