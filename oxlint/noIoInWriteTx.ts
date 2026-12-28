import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { property, serviceBindings } from "./serviceBindings.ts";
import { asAstNode, resolveVariable } from "./utils.ts";

const FENCED = new Set([
  "Engine",
  "Host",
  "HostPorts",
  "ProjectNetworks",
  "Caddy",
  "CloudflareIps",
  "CloudflareDns",
  "BackupStore",
  "Discord",
]);
const CONSOLE = new Set([
  "attach",
  "detach",
  "awaitAttached",
  "write",
  "waitForLine",
  "readAfter",
  "readRange",
  "sweepRings",
]);
const HOOKS = new Set(["beforeInsert", "afterInsert", "failed"]);

const fenced = (service: string, method: string) =>
  (FENCED.has(service) &&
    !["use", "useSync", "installation", "invalidateDiskUsageCache"].includes(method)) ||
  (service === "BuildKit" && ["run", "probe", "usable"].includes(method)) ||
  (service === "Credentials" && (method === "hashPassword" || method === "verifyPassword")) ||
  (service === "ConsoleBroker" && CONSOLE.has(method));

export const noIoInWriteTx = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep fenced I/O and nested commits out of write transactions." },
  },
  create(context) {
    const source = context.sourceCode;
    const serviceOf = serviceBindings(source);
    const visited = new Set<ESTree.Node>();
    const captures = new Set<ESTree.Node>();

    const member = (node: ESTree.Node) => {
      if (node.type === "MemberExpression")
        return { object: node.object, method: property(node.property) };
      if (node.type !== "Identifier") return;
      const definition = resolveVariable(source, node)?.defs[0];
      if (definition?.node.type !== "VariableDeclarator") return;
      const { id, init } = definition.node;
      if (id.type === "ObjectPattern" && definition.name.parent.type === "Property") {
        return { object: init, method: property(definition.name.parent.key) };
      }
      if (init?.type === "MemberExpression")
        return { object: init.object, method: property(init.property) };
      return;
    };

    const bodies = (call: ESTree.CallExpression) => {
      const callee = call.callee;
      if (callee.type === "Identifier") {
        if (callee.name === "commitStepData") return [0];
        if (callee.name === "runUnitConfig") return [3, 4];
      }
      const target = member(callee);
      if (!target) return [];
      const { method, object } = target;
      if (method === "commit" || method === "commitStepData") return [0];
      if (
        method !== "run" &&
        method !== "runSystem" &&
        method !== "runNeeding" &&
        method !== "record"
      )
        return [];
      const service = serviceOf(object);
      if (service !== "Authorizer" && service !== "authorizer") return [];
      if (method === "runNeeding") return [1, 2];
      if (method === "record") return [1];
      return [3];
    };

    const inspect = (node: ESTree.Node | null | undefined, captured = false): void => {
      if (captured && node?.type === "YieldExpression") return;
      const seen = captured ? captures : visited;
      if (
        !node ||
        seen.has(node) ||
        (node.type.startsWith("TS") &&
          node.type !== "TSAsExpression" &&
          node.type !== "TSSatisfiesExpression" &&
          node.type !== "TSNonNullExpression")
      )
        return;
      seen.add(node);
      const outside =
        captured &&
        node.type !== "FunctionExpression" &&
        node.type !== "ArrowFunctionExpression" &&
        node.type !== "FunctionDeclaration";
      if (node.type === "Property") {
        if (property(node.key) !== "hotUpdates") inspect(node.value, outside);
        return;
      }
      if (node.type === "Identifier") {
        const definition = resolveVariable(source, node)?.defs[0];
        if (definition?.type === "FunctionName") inspect(definition.node);
        if (definition?.node.type === "VariableDeclarator") {
          if (definition.node.id.type === "ObjectPattern") {
            const target = member(node);
            const service = serviceOf(target?.object);
            if (service && target?.method && fenced(service, target.method)) {
              context.report({
                node,
                message: `Move ${service}.${target.method} outside the write transaction.`,
              });
              return;
            }
          }
          inspect(definition.node.init, true);
        }
        return;
      }
      if (node.type === "CallExpression" && bodies(node).length > 0) {
        context.report({
          node,
          message: "A write transaction cannot start another commit. Use the existing transaction.",
        });
        return;
      }
      if (node.type === "MemberExpression") {
        const service = serviceOf(node.object);
        const method = property(node.property);
        if (service && method && fenced(service, method)) {
          context.report({
            node,
            message: `Move ${service}.${method} outside the write transaction.`,
          });
          return;
        }
        inspect(node.object, outside);
        if (node.computed) inspect(node.property, outside);
        return;
      }
      for (const key of source.visitorKeys[node.type] ?? []) {
        const child: unknown = Reflect.get(node, key);
        for (const entry of Array.isArray(child) ? child : [child]) {
          const current = asAstNode(entry);
          if (Option.isSome(current)) inspect(current.value, outside);
        }
      }
    };
    return {
      CallExpression(node) {
        for (const index of bodies(node)) inspect(node.arguments[index]);
      },
      Property(node) {
        if (HOOKS.has(property(node.key) ?? "")) inspect(node.value);
      },
    };
  },
});
