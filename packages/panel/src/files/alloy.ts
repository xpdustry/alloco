import type * as CodemirrorLanguage from "@codemirror/language";

interface State {
  /** The indentation of each line that opened a bracket still open. */
  open: Array<number>;
  /** What a line break does not end. */
  within: "raw" | "comment" | null;
}

const STRING = /^"(?:[^"\\]|\\.)*(?:"|\\?$)/u;
const PATH = /^[\p{L}_][\p{L}\p{Nd}_]*(?:\.[\p{L}_][\p{L}\p{Nd}_]*)*/u;
const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iu;
const OPERATOR = /^(?:\|\||&&|[=!<>]=?|[-+*/%^])/u;

const ASSIGNED = /^\s*=(?!=)/u;
const CALLED = /^\s*\(/u;
const BLOCK = /^\s*(?:"[^"]*"\s*)?\{/u;

const matches = (stream: CodemirrorLanguage.StringStream, pattern: RegExp) =>
  stream.match(pattern, false) !== null;

const readWithin = (
  stream: CodemirrorLanguage.StringStream,
  state: State,
  within: "raw" | "comment",
) => {
  const end = within === "raw" ? "`" : "*/";
  if (stream.skipTo(end) === true) {
    stream.match(end);
    state.within = null;
  } else stream.skipToEnd();
  return within === "raw" ? "string" : "comment";
};

const styleOfPath = (stream: CodemirrorLanguage.StringStream) => {
  if (matches(stream, ASSIGNED)) return "propertyName";
  if (matches(stream, CALLED)) return "variableName.function";
  if (matches(stream, BLOCK)) return "typeName";
  return /^(?:true|false|null)$/u.test(stream.current()) ? "atom" : "variableName";
};

const readBracket = (stream: CodemirrorLanguage.StringStream, state: State) => {
  if (stream.eat(/[{[(]/u) !== undefined) state.open.push(stream.indentation());
  else if (stream.eat(/[}\])]/u) !== undefined) state.open.pop();
  else return false;
  return true;
};

/** Splits tokens as Grafana Alloy does in `syntax/scanner/scanner.go`. */
export const alloy: CodemirrorLanguage.StreamParser<State> = {
  name: "alloy",
  startState: () => ({ open: [], within: null }),
  token: (stream, state) => {
    if (state.within !== null) return readWithin(stream, state, state.within);
    if (stream.eatSpace()) return null;
    if (stream.match("//") === true) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*") === true) return readWithin(stream, state, (state.within = "comment"));
    if (stream.match("`") === true) return readWithin(stream, state, (state.within = "raw"));
    if (stream.match(STRING) !== null) return matches(stream, ASSIGNED) ? "propertyName" : "string";
    if (stream.match(PATH) !== null) return styleOfPath(stream);
    if (stream.match(NUMBER) !== null) return "number";
    if (stream.match(OPERATOR) !== null) return "operator";
    if (readBracket(stream, state)) return "punctuation";
    return stream.next() === "," ? "punctuation" : null;
  },
  indent: ({ open, within }, after, { unit }) => {
    if (within !== null) return null;
    const from = open.at(-1);
    if (from === undefined) return 0;
    return /^\s*[}\])]/u.test(after) ? from : from + unit;
  },
  languageData: {
    commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    indentOnInput: /^\s*[}\])]$/u,
  },
};
