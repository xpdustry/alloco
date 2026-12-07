import { defineRule, type ESTree } from "@oxlint/plugins";

/** Only `api/seen.ts` may construct a `SeenRevision` from a raw number. */
const MAKER = /(^|\/)api\/seen\.ts$/u;

const FORGED =
  "Do not cast or narrow to SeenRevision: take the revision from the draft the change was made over (useEdit, usePinned).";

const namesSeenRevision = (type: ESTree.TSType | null | undefined): boolean => {
  if (type?.type !== "TSTypeReference") return false;
  const name = type.typeName;
  return name.type === "Identifier"
    ? name.name === "SeenRevision"
    : name.type === "TSQualifiedName" && name.right.name === "SeenRevision";
};

export const seenRevision = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "A revision sent with a change comes from the draft it was made over (`useEdit`, `usePinned`, a draft model's `seenIn`), never from a cast, and screens never name their own.",
    },
  },
  create: (context) => {
    const filename = context.filename.replaceAll("\\", "/");
    if (MAKER.test(filename)) return {};
    const screen = filename.endsWith(".tsx");
    return {
      TSAsExpression(node) {
        if (namesSeenRevision(node.typeAnnotation)) context.report({ node, message: FORGED });
      },
      TSTypeAssertion(node) {
        if (namesSeenRevision(node.typeAnnotation)) context.report({ node, message: FORGED });
      },
      TSTypePredicate(node) {
        if (namesSeenRevision(node.typeAnnotation?.typeAnnotation)) {
          context.report({ node, message: FORGED });
        }
      },
      CallExpression(node) {
        if (!screen || node.callee.type !== "Identifier" || node.callee.name !== "seenIn") return;
        context.report({
          node,
          message:
            "A screen takes its revision from useEdit or usePinned, which hold it with the draft: seenIn is for draft models, where the read it is given is the draft's own.",
        });
      },
    };
  },
});
