import { defineRule, type ESTree } from "@oxlint/plugins";

/** Effect, Console, and Logger methods that emit or retain their arguments. */
const LOGGING_MEMBERS = new Set([
  "annotateCurrentSpan",
  "annotateLogs",
  "die",
  "dieMessage",
  "dieSync",
  "emit",
  "fail",
  "failSync",
  "log",
  "logDebug",
  "logError",
  "logFatal",
  "logInfo",
  "logTrace",
  "logWarning",
  "withSpan",
]);

const LOGGING_RECEIVERS = new Set(["Console", "Effect", "Logger", "console"]);
const LOGGER_IDENTIFIER = /logger$/iu;

/** Error and Problem constructors whose messages appear in logs, traces, and HTTP responses. */
const ERROR_CONSTRUCTOR =
  /(?:Error|Problem|Failure|Defect|NotFound|Conflict|Denied|Refused|Forbidden|Unauthorized|Expired|Timeout|Unavailable)$/u;

const AUDIT = /audit/iu;

const isRedactedValue = (node: ESTree.CallExpression) =>
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "Redacted" &&
  node.callee.property.type === "Identifier" &&
  node.callee.property.name === "value";

const calleeName = (callee: ESTree.Node): string | undefined => {
  if (callee.type === "Identifier") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
  ) {
    return callee.property.name;
  }
  return undefined;
};

const receiverName = (node: ESTree.Expression): string | undefined => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  return undefined;
};

const sinkOf = (node: ESTree.Node): string | undefined => {
  if (node.type === "ThrowStatement") return "throw";
  if (node.type === "NewExpression") {
    const name = calleeName(node.callee);
    return name !== undefined && ERROR_CONSTRUCTOR.test(name) ? `new ${name}` : undefined;
  }
  if (node.type !== "CallExpression") return undefined;
  const { callee } = node;
  const name = calleeName(callee);
  if (name === undefined) return undefined;
  if (AUDIT.test(name)) return name;
  if (callee.type === "MemberExpression") {
    const receiver = receiverName(callee.object);
    if (receiver !== undefined && AUDIT.test(receiver)) {
      return `${receiver}.${name}`;
    }
    if (
      receiver !== undefined &&
      (LOGGING_RECEIVERS.has(receiver) || LOGGER_IDENTIFIER.test(receiver)) &&
      (receiver === "console" || LOGGING_MEMBERS.has(name))
    ) {
      return `${receiver}.${name}`;
    }
  }
  return undefined;
};

const isImmediateCallback = (node: ESTree.Node): boolean =>
  (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") &&
  node.parent.type === "CallExpression";

const isFunctionBoundary = (node: ESTree.Node): boolean =>
  node.type === "FunctionDeclaration" ||
  ((node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") &&
    !isImmediateCallback(node));

export const noUnredactedSecretLog = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Never pass Redacted.value(...) into a log, audit, span, failure or error constructor.",
    },
  },
  create: (context) => ({
    CallExpression(node) {
      if (!isRedactedValue(node)) return;
      let current: ESTree.Node = node;
      while (!isFunctionBoundary(current) && current.type !== "Program") {
        const parent: ESTree.Node = current.parent;
        const sink = sinkOf(parent);
        if (sink !== undefined) {
          context.report({
            node,
            message: `${sink} keeps what it is given: pass the Redacted itself (it prints as <redacted>), never Redacted.value(...).`,
          });
          return;
        }
        current = parent;
      }
    },
  }),
});
