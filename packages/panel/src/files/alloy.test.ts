import * as CodemirrorLanguage from "@codemirror/language";
import * as CodemirrorState from "@codemirror/state";
import { assert, describe, it } from "@effect/vitest";
import * as LezerHighlight from "@lezer/highlight";

import { alloy } from "./alloy.ts";

const language = CodemirrorLanguage.StreamLanguage.define(alloy);

/** Each coloured piece of `source` with its colour, without the punctuation. */
const piecesOf = (source: string) => {
  const pieces: Array<string> = [];
  LezerHighlight.highlightTree(
    language.parser.parse(source),
    LezerHighlight.classHighlighter,
    (from, to, classes) => {
      const style = classes.replaceAll("tok-", "");
      if (style !== "punctuation") pieces.push(`${style}: ${source.slice(from, to)}`);
    },
  );
  return pieces;
};

describe("alloy", () => {
  it("tells blocks, attributes, calls and references apart", () => {
    const source = `// Apps
otelcol.receiver.otlp "apps" {
  http {
    auth = otelcol.auth.basic.ingest.handler
    key  = sys.env("KEY") /* from
    the host */
  }
  targets = [{ "job" = "a\\"b", port = 12347 }]
  enabled = true
}`;
    assert.deepStrictEqual(piecesOf(source), [
      "comment: // Apps",
      "typeName: otelcol.receiver.otlp",
      'string: "apps"',
      "typeName: http",
      "propertyName: auth",
      "operator: =",
      "variableName: otelcol.auth.basic.ingest.handler",
      "propertyName: key",
      "operator: =",
      "variableName: sys.env",
      'string: "KEY"',
      "comment: /* from",
      "comment:     the host */",
      "propertyName: targets",
      "operator: =",
      'propertyName: "job"',
      "operator: =",
      'string: "a\\"b"',
      "propertyName: port",
      "operator: =",
      "number: 12347",
      "propertyName: enabled",
      "operator: =",
      "atom: true",
    ]);
  });

  it("carries a raw string over lines, and reads == as a comparison", () => {
    assert.deepStrictEqual(piecesOf('a = `x "\n// y` + b == 1'), [
      "propertyName: a",
      "operator: =",
      'string: `x "',
      "string: // y`",
      "operator: +",
      "variableName: b",
      "operator: ==",
      "number: 1",
    ]);
  });

  it("ends a string at its line, even after a dangling backslash", () => {
    assert.deepStrictEqual(piecesOf('path = "/tmp/*\\\nlogging {}'), [
      "propertyName: path",
      "operator: =",
      'string: "/tmp/*\\',
      "typeName: logging",
    ]);
  });

  it("indents once for brackets that open on one line", () => {
    const state = CodemirrorState.EditorState.create({
      doc: "a {\n  targets = [{\n\n  }]\n}",
      extensions: language,
    });
    const indentAt = (line: number) =>
      CodemirrorLanguage.getIndentation(state, state.doc.line(line).from);
    assert.deepStrictEqual([2, 3, 4, 5].map(indentAt), [2, 4, 2, 0]);
  });
});
