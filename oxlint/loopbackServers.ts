import { defineRule, type ESTree } from "@oxlint/plugins";

const HOST_KEYS = new Map([
  ["NodeHttpServer", "host"],
  ["NodeSocketServer", "host"],
  ["BunHttpServer", "hostname"],
  ["BunSocketServer", "host"],
]);

const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::"]);

const property = (options: ESTree.ObjectExpression, key: string) =>
  options.properties.find(
    (candidate) =>
      candidate.type === "Property" &&
      candidate.key.type === "Identifier" &&
      candidate.key.name === key,
  );

const listensEverywhere = (options: ESTree.ObjectExpression, hostKey: string) => {
  if (property(options, "port") === undefined) {
    return false;
  }
  const host = property(options, hostKey);
  if (host === undefined) {
    return true;
  }
  return (
    host.type === "Property" &&
    host.value.type === "Literal" &&
    WILDCARD_HOSTS.has(String(host.value.value))
  );
};

export const loopbackServers = defineRule({
  meta: {
    type: "problem",
    docs: { description: "A server names the host it listens on, and never all interfaces." },
  },
  create: (context) => ({
    CallExpression(node) {
      const callee = node.callee;
      if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier") {
        return;
      }
      const hostKey = HOST_KEYS.get(callee.object.name);
      if (hostKey === undefined) return;
      for (const argument of node.arguments) {
        if (argument.type === "ObjectExpression" && listensEverywhere(argument, hostKey)) {
          context.report({
            node: argument,
            message: `This server listens on all interfaces. Please set ${hostKey} to a loopback address.`,
          });
        }
      }
    },
  }),
});
