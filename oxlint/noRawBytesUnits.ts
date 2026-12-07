import { defineRule, type ESTree } from "@oxlint/plugins";

/** Matches decimal byte units as standalone words (`512 MB`, `2GB`, `TB`), excluding codes like `en-GB`. */
const DECIMAL_UNIT = /(?<![A-Za-z_-])(?<unit>[KMGTP]B|kB)(?![A-Za-z_-])/u;

const BINARY: Readonly<Record<string, string>> = {
  KB: "KiB",
  kB: "KiB",
  MB: "MiB",
  GB: "GiB",
  TB: "TiB",
  PB: "PiB",
};

export const noRawBytesUnits = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Panel copy shows sizes in binary units (KiB, MiB, GiB, TiB), never decimal KB/MB/GB/TB.",
    },
  },
  create: (context) => {
    const check = (node: ESTree.Node, text: string) => {
      const unit = DECIMAL_UNIT.exec(text)?.groups?.["unit"];
      if (unit === undefined) return;
      context.report({
        node,
        message: `Write ${BINARY[unit] ?? "a binary unit"}, not ${unit}: alloco counts sizes in powers of 1024. Format numbers with contract/pure's Bytes helpers.`,
      });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
      JSXText(node) {
        check(node, node.value);
      },
    };
  },
});
