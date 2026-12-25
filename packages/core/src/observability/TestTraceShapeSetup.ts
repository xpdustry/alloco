/**
 * Vitest setup: every span a test makes through Effect's default tracer is watched, and a test
 * whose code shows a span shaped to grow one endless trace fails. See `TestTraceShape`.
 *
 * `ALLOCO_TRACE_SHAPE_STATS=<file>` records the largest counts instead of failing, to tune limits.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a vitest setup file runs outside any Effect.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a vitest setup file runs outside any Effect.
import * as NodePath from "node:path";

import * as Tracer from "effect/Tracer";
import { afterAll, afterEach } from "vitest";

import * as TestTraceShape from "./TestTraceShape.ts";

interface Installed {
  readonly findings: Array<TestTraceShape.Finding>;
  readonly largest: Map<string, number>;
}

// oxlint-disable-next-line effecttsgo/process-env -- a vitest setup file runs outside any Effect.
const STATS = process.env["ALLOCO_TRACE_SHAPE_STATS"];

// Files share workers and this runs once per file: install once, keep one state.
const KEY = Symbol.for("alloco/TestTraceShape");

const isInstalled = (value: unknown): value is Installed =>
  typeof value === "object" && value !== null && "findings" in value && "largest" in value;

/** Test files, harnesses and fakes: their spans may outlive what they start. */
const TEST_SOURCE = /(\.test\.ts|\/Test[A-Z][^/]*\.ts|\/Fake[A-Z][^/]*\.ts)$/;
const SPAN_NAME = /(?:(?:Effect\.fn|withSpan|ownTrace)\(\s*|\btrace: )"([^"]+)"/g;
/** Spans Effect's HTTP server and client make, named by method. */
const HTTP_SPAN = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;

const PACKAGES = ["cli", "core", "mcp", "runtime", "server", "worker"];

/** Every span name production code in `PACKAGES` gives. */
const productionSpans = (): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const name of PACKAGES) {
    const root = NodePath.resolve(import.meta.dirname, "../../..", name, "src");
    for (const entry of NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = `/${entry}`;
      if (!file.endsWith(".ts") || TEST_SOURCE.test(file)) continue;
      const text = NodeFS.readFileSync(NodePath.join(root, entry), "utf8");
      for (const match of text.matchAll(SPAN_NAME)) if (match[1] !== undefined) names.add(match[1]);
    }
  }
  return names;
};

const install = (): Installed => {
  const findings: Array<TestTraceShape.Finding> = [];
  const largest = new Map<string, number>();
  const production = productionSpans();
  // Effect falls back to this object whenever a fiber has no tracer of its own, so wrapping its
  // method in place reaches every test without touching their harnesses.
  const native = Tracer.nativeTracer;
  const watched = TestTraceShape.watch(
    { span: native.span.bind(native) },
    (finding) => {
      if (STATS === undefined) findings.push(finding);
    },
    {
      judges: (name) => production.has(name) || HTTP_SPAN.test(name),
      observe:
        STATS === undefined
          ? undefined
          : (kind, parent, child, count) => {
              const key = `${kind}\t${parent}\t${child}`;
              if (count > (largest.get(key) ?? 0)) largest.set(key, count);
            },
    },
  );
  native.span = watched.span.bind(watched);
  const installed: Installed = { findings, largest };
  Reflect.set(globalThis, KEY, installed);
  return installed;
};

const existing: unknown = Reflect.get(globalThis, KEY);
const installed = isInstalled(existing) ? existing : install();

/** Fails with what was found since the last check, each shape once. */
const check = () => {
  const found = new Map<string, TestTraceShape.Finding>();
  for (const finding of installed.findings.splice(0)) {
    found.set(`${finding.kind}\u0000${finding.parent}\u0000${finding.child}`, finding);
  }
  if (found.size === 0) return;
  throw new Error(
    [
      "Spans that grow one endless trace, which Tempo drops once it is too large:",
      ...[...found.values()].map((finding) => `- ${TestTraceShape.describeFinding(finding)}`),
      "Run the work that repeats apart from the span (Spans.apart), give each item its own trace (Spans.ownTrace), or no tracing (Effect.withTracerEnabled(false)). See core/observability/TestTraceShape.ts.",
    ].join("\n"),
  );
};

afterEach(check);

afterAll(() => {
  // A fiber can still add spans after a file's last test: those fail the file, not the next one.
  check();
  if (STATS === undefined) return;
  const lines = [...installed.largest].map(([key, count]) => `${key}\t${count}\n`);
  NodeFS.appendFileSync(STATS, lines.join(""));
  installed.largest.clear();
});
