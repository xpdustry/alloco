import * as CodemirrorLanguage from "@codemirror/language";
import { assert, describe, it } from "@effect/vitest";
import * as LezerHighlight from "@lezer/highlight";

import { caddyfile } from "./caddyfile.ts";

const { parser } = CodemirrorLanguage.StreamLanguage.define(caddyfile);

/** Each coloured piece of `source` with its colour. */
const piecesOf = (source: string) => {
  const pieces: Array<string> = [];
  LezerHighlight.highlightTree(
    parser.parse(source),
    LezerHighlight.classHighlighter,
    (from, to, classes) => {
      pieces.push(`${classes.replaceAll("tok-", "")}: ${source.slice(from, to)}`);
    },
  );
  return pieces;
};

describe("caddyfile", () => {
  it("tells sites, directives, matchers and placeholders apart", () => {
    const source = `{
	admin off
}
(logs) {
	log
}
example.com, # both
www.example.com {
	import logs
	@api path /api/*
	reverse_proxy @api game:25565
	redir https://{host}{uri} 301
	respond "say \\"hi\\"" 200
	root /srv/{$SITE:www}
}`;
    assert.deepStrictEqual(piecesOf(source), [
      "punctuation: {",
      "keyword: admin",
      "punctuation: }",
      "variableName definition: (logs)",
      "punctuation: {",
      "keyword: log",
      "punctuation: }",
      "typeName: example.com,",
      "comment: # both",
      "typeName: www.example.com",
      "punctuation: {",
      "keyword: import",
      "labelName: @api",
      "string2: /api/*",
      "keyword: reverse_proxy",
      "labelName: @api",
      "keyword: redir",
      "string2: https://",
      "variableName2: {host}{uri}",
      "number: 301",
      "keyword: respond",
      'string: "say \\"hi\\""',
      "number: 200",
      "keyword: root",
      "string2: /srv/",
      "variableName2: {$SITE:www}",
      "punctuation: }",
    ]);
  });

  it("reads one site without braces, continued lines and heredocs as Caddy does", () => {
    const source = `:8080
header X-Tag a#b \\
	next
respond <<HTML
	{ # not a comment
	HTML 200
file_server`;
    assert.deepStrictEqual(piecesOf(source), [
      "typeName: :8080",
      "keyword: header",
      "keyword: respond",
      "string: <<HTML",
      "string: \t{ # not a comment",
      "string: \tHTML",
      "number: 200",
      "keyword: file_server",
    ]);
  });
});
