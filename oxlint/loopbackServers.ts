import { defineRule, type ESTree } from "@oxlint/plugins";

const SERVER_MODULES = new Set(["NodeHttpServer", "NodeSocketServer"]);

const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::"]);

const property = (options: ESTree.ObjectExpression, key: string) =>
  options.properties.find(
    (candidate) =>
      candidate.type === "Property" &&
      candidate.key.type === "Identifier" &&
      candidate.key.name === key,
  );

const listensEverywhere = (options: ESTree.ObjectExpression) => {
  if (property(options, "port") === undefined) {
    return false;
  }
  const host = property(options, "host");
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
    MemberExpression(node) {
      if (
        node.object.type === "Identifier" &&
        node.object.name === "NodeHttpServer" &&
        node.property.type === "Identifier" &&
        node.property.name === "layerTest"
      ) {
        context.report({
          node,
          message: "NodeHttpServer.layerTest listens on all interfaces; listen on 127.0.0.1.",
        });
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      if (
        callee.type !== "MemberExpression" ||
        callee.object.type !== "Identifier" ||
        !SERVER_MODULES.has(callee.object.name)
      ) {
        return;
      }
      for (const argument of node.arguments) {
        if (argument.type === "ObjectExpression" && listensEverywhere(argument)) {
          context.report({
            node: argument,
            message: "A port without a loopback host listens on all interfaces; set host.",
          });
        }
      }
    },
  }),
});
