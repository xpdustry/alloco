import { defineRule, type ESTree } from "@oxlint/plugins";

/*
 * Warnings, notes and failures share one look: ui/Callout.tsx for a message, and the tone tokens
 * in index.css (`bg-warning-surface`, `border-warning-border`, `text-warning-foreground`) for
 * anything else that carries a tone. Raw Tailwind hues and hand-mixed tints drift per screen.
 */
const HUE =
  /^-?(?:text|bg|border(?:-[xytrblse])?|ring|outline|fill|stroke|decoration|from|via|to|shadow|divide|accent|caret)-(?:amber|yellow|orange)-\d{2,3}(?:\/\S+)?$/u;
const TINT = /^(bg|border(?:-[xytrblse])?)-(warning|info|success|destructive)\/\S+$/u;
const PRIMITIVE = /(?:^|\/)ui\/reui\/alert(?:\.tsx)?$/u;

/** Drops variants such as `hover:` or `max-md:`, without splitting inside an arbitrary `[...]`. */
const utilityOf = (token: string) => {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const char = token[index];
    if (char === "[") depth++;
    else if (char === "]") depth--;
    else if (char === ":" && depth === 0) start = index + 1;
  }
  return token.slice(start).replace(/^!|!$/gu, "");
};

export const panelTone = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Use Callout or the tone tokens instead of hand-rolled tone colours." },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string) => {
      const surfaces = new Map<string, Set<string>>();
      for (const token of text.split(/\s+/u)) {
        if (token === "") continue;
        const utility = utilityOf(token);
        if (HUE.test(utility)) {
          context.report({
            node,
            message: `\`${utility}\` hand-rolls a warning colour. Use <Callout tone="warning"> for a message, or the tone tokens (text-warning-foreground, bg-warning-surface, border-warning-border).`,
          });
          continue;
        }
        const tint = TINT.exec(utility);
        if (tint === null) continue;
        const [, part = "", tone = ""] = tint;
        const parts = surfaces.get(tone) ?? new Set<string>();
        parts.add(part.startsWith("border") ? "border" : "bg");
        surfaces.set(tone, parts);
      }
      for (const [tone, parts] of surfaces) {
        if (parts.size < 2) continue;
        context.report({
          node,
          message: `This hand-mixes ${tone === "info" ? "an" : "a"} ${tone} surface. Use <Callout> for a message, or bg-${tone}-surface and border-${tone}-border.`,
        });
      }
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateLiteral(node) {
        check(node, node.quasis.map((quasi) => quasi.value.cooked ?? "").join(" "));
      },
      ImportDeclaration(node) {
        if (PRIMITIVE.test(node.source.value)) {
          context.report({
            node,
            message:
              "Use Callout from ui/Callout.tsx. ReUI's alert is its primitive and stays inside ui/.",
          });
        }
      },
    };
  },
});
