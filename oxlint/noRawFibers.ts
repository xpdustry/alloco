import { defineRule, type ESTree } from "@oxlint/plugins";

import { posixFilename } from "./utils.ts";

/** `effect/Stream` and the like: the module a guarded member is read from. */
const EFFECT_MODULE = /^effect\/(?<module>[A-Z]\w*)$/u;

/** A rule that refuses each member in `members` outside the files matching `home`. */
const refusing = (options: {
  readonly description: string;
  readonly members: ReadonlySet<string>;
  readonly home: RegExp;
  readonly message: (member: string) => string;
}) =>
  defineRule({
    meta: { type: "problem", docs: { description: options.description } },
    create: (context) => {
      if (options.home.test(posixFilename(context.physicalFilename))) return {};
      // `import * as Fx from "effect/Effect"` reads `Fx.forkScoped`: the name it goes by here.
      const modules = new Map<string, string>();
      const moduleOf = (node: ESTree.Node) =>
        node.type === "Identifier" ? (modules.get(node.name) ?? node.name) : undefined;
      const refuse = (node: ESTree.Node, member: string) => {
        if (options.members.has(member)) context.report({ node, message: options.message(member) });
      };
      return {
        ImportDeclaration(node) {
          const module = EFFECT_MODULE.exec(node.source.value)?.groups?.["module"];
          if (module === undefined) return;
          for (const specifier of node.specifiers) {
            if (specifier.type === "ImportNamespaceSpecifier") {
              modules.set(specifier.local.name, module);
            } else if (
              specifier.type === "ImportSpecifier" &&
              specifier.imported.type === "Identifier"
            ) {
              refuse(specifier, `${module}.${specifier.imported.name}`);
            }
          }
        },
        MemberExpression(node) {
          const module = moduleOf(node.object);
          if (module === undefined) return;
          if (!node.computed && node.property.type === "Identifier") {
            refuse(node, `${module}.${node.property.name}`);
          } else if (node.computed && node.property.type === "Literal") {
            refuse(node, `${module}.${String(node.property.value)}`);
          }
        },
        // `const { forkScoped } = Effect`
        VariableDeclarator(node) {
          if (node.id.type !== "ObjectPattern" || node.init === null) return;
          const module = moduleOf(node.init);
          if (module === undefined) return;
          for (const property of node.id.properties) {
            if (property.type === "Property" && property.key.type === "Identifier") {
              refuse(property, `${module}.${property.key.name}`);
            }
          }
        },
      };
    },
  });

/**
 * A forked fiber inherits the span it is forked under. Long after that span ended, every span the
 * fiber makes still joins its trace, which grows until the tracing backend rejects it.
 */
export const noRawFork = refusing({
  description:
    "Fibers start through core/fibers/Background.ts or core/fibers/Attached.ts, never a raw fork.",
  members: new Set([
    "Effect.forkChild",
    "Effect.forkDetach",
    "Effect.forkIn",
    "Effect.forkScoped",
    ...["FiberHandle", "FiberMap", "FiberSet"].flatMap((collection) =>
      ["run", "runtime", "runtimePromise", "makeRuntime", "makeRuntimePromise"].map(
        (start) => `${collection}.${start}`,
      ),
    ),
  ]),
  home: /(?:^|\/)fibers\/(?:Attached|Background)\.ts$/u,
  message: (member) =>
    `Start this fiber with Background (core/fibers/Background.ts) if it outlives what starts it, or with Attached (core/fibers/Attached.ts) if it ends with it. ${member} keeps the span it is forked under: everything the fiber ever does would join that trace.`,
});

const LOOPS: Readonly<Record<string, string>> = {
  "Effect.forever": "Loops.forever",
  "Effect.repeat": "Loops.repeat",
  "Effect.repeatOrElse": "Loops.repeat",
  "Effect.schedule": "Loops.repeat",
  "Effect.scheduleFrom": "Loops.repeat",
  "Effect.whileLoop": "Loops.forever or Loops.repeat",
  "Effect.iterate": "Loops.repeat",
  "Effect.loop": "Loops.repeat",
  "Stream.runForEach": "Loops.each if the stream may never end, or Bounded.each if it ends",
  "Stream.runForEachArray": "Loops.each if the stream may never end, or Bounded.each if it ends",
  "Stream.runForEachWhile": "Bounded.eachWhile",
  "Stream.runDrain": "Loops.each if the stream may never end, or Bounded.drain if it ends",
  "Effect.retry": "Bounded.retry (at most `times` more) or Loops.retry",
  "Effect.retryOrElse": "Bounded.retry (at most `times` more) or Loops.retry",
};

/** A loop inside a span puts every pass it ever makes into that span's trace. */
export const noRawLoop = refusing({
  description:
    "Loops, stream handlers and retries run through core/fibers/Loops.ts or core/fibers/Bounded.ts, never the raw Effect or Stream ones.",
  members: new Set(Object.keys(LOOPS)),
  home: /(?:^|\/)fibers\/(?:Bounded|Loops)\.ts$/u,
  message: (member) =>
    `Use ${LOOPS[member] ?? "Loops"} (core/fibers/Loops.ts, core/fibers/Bounded.ts). Inside a span, ${member} puts every pass it ever makes into that span's trace. Loops leaves the span; Bounded stays in it, for what is known to end.`,
});

/** A context captured inside a span carries that span to wherever it is replayed. */
export const noRawContextCapture = refusing({
  description: "A context is captured with Spans.services, never a raw Effect.context.",
  members: new Set(["Effect.context", "Effect.contextWith"]),
  home: /(?:^|\/)fibers\/Spans\.ts$/u,
  message: () =>
    "Capture the context with Spans.services (core/fibers/Spans.ts). The whole context also holds the span and the locks held here, and replaying it later would add to a trace that has ended.",
});
