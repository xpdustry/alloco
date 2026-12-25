import { defineRule, type ESTree } from "@oxlint/plugins";

const RESOURCE_EVENTS = new Set(["resource.changed", "resource.deleted"]);

const isTypeKey = (key: ESTree.Node) =>
  (key.type === "Identifier" && key.name === "type") ||
  (key.type === "Literal" && key.value === "type");

export const noRawResourceEvent = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "resource.changed and resource.deleted drafts are built by core/events/EventDrafts.ts, never by hand.",
    },
  },
  create: (context) => ({
    Property(node) {
      if (
        !node.computed &&
        isTypeKey(node.key) &&
        node.value.type === "Literal" &&
        typeof node.value.value === "string" &&
        RESOURCE_EVENTS.has(node.value.value)
      ) {
        context.report({
          node,
          message: `Build this ${node.value.value} event with resourceChanged or resourceDeleted from core/events/EventDrafts.ts, so every draft names its scope and resource the same way.`,
        });
      }
    },
  }),
});
