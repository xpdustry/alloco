import type * as CodemirrorLanguage from "@codemirror/language";

interface State {
  depth: number;
  /** The next token is the first of its line. */
  opens: boolean;
  /** The line names sites, or a snippet. A comma carries it on to the next line. */
  heading: boolean;
  /** A single site needs no braces: the lines after its address are directives. */
  bare: boolean;
  /** The line before ended in a backslash. */
  continued: boolean;
  style: string | null;
  quote: '"' | "`" | null;
  heredoc: string | null;
}

const PLACEHOLDER = /^\{[^\s{}]+\}/u;
const HEREDOC = /^<<([\w-]+)\s*$/u;
const AMOUNT = /^(?:[1-5]xx|\d+(?:\.\d+)?(?:[a-zµ]{1,3}|%)?)(?=\s|$)/iu;
const PLACE = /^(?:\/|\*|[a-z\d+.-]+:\/\/)/iu;

const matches = (stream: CodemirrorLanguage.StringStream, pattern: RegExp) =>
  stream.match(pattern, false) !== null;

const styleOf = (stream: CodemirrorLanguage.StringStream, { opens, heading }: State) => {
  if (heading) return matches(stream, /^&?\(/u) ? "def" : "typeName";
  if (matches(stream, /^@/u)) return "labelName";
  if (opens) return "keyword";
  if (matches(stream, AMOUNT)) return "number";
  return matches(stream, PLACE) ? "string.special" : null;
};

const startLine = (state: State) => {
  if (state.continued) {
    state.continued = false;
    return;
  }
  if (state.heading) state.bare = true;
  state.heading = false;
  state.opens = true;
};

const readQuoted = (stream: CodemirrorLanguage.StringStream, state: State) => {
  let escaped = false;
  while (!stream.eol()) {
    const char = stream.next();
    if (char === state.quote && !escaped) {
      state.quote = null;
      break;
    }
    escaped = state.quote === '"' && char === "\\" && !escaped;
  }
  return "string";
};

const readHeredoc = (stream: CodemirrorLanguage.StringStream, state: State, marker: string) => {
  if (stream.skipTo(marker) === true) {
    stream.match(marker);
    state.heredoc = null;
  } else stream.skipToEnd();
  return "string";
};

/** Reads what counts only at the start of a token, and otherwise settles the style of the token. */
const readStart = (stream: CodemirrorLanguage.StringStream, state: State): string | undefined => {
  if (stream.match(/^#/u) !== null) {
    stream.skipToEnd();
    return "comment";
  }
  if (stream.match(/^\{(?=\s|$)/u) !== null) {
    state.depth += 1;
    state.heading = false;
    return "punctuation";
  }
  if (stream.match(/^\}(?=\s|$)/u) !== null) {
    state.depth = Math.max(0, state.depth - 1);
    return "punctuation";
  }
  if (state.opens && state.depth === 0 && !state.bare) {
    state.heading = !matches(stream, /^import\s/u);
  }
  state.style = styleOf(stream, state);
  state.opens = false;
  const quote = stream.eat(/["`]/u);
  if (quote === '"' || quote === "`") {
    state.quote = quote;
    return readQuoted(stream, state);
  }
  const heredoc = stream.string.slice(stream.pos).match(HEREDOC)?.[1];
  if (heredoc === undefined) return undefined;
  state.heredoc = heredoc;
  stream.skipToEnd();
  return "string";
};

const readRest = (stream: CodemirrorLanguage.StringStream, state: State) => {
  if (stream.match(PLACEHOLDER) !== null) return "variableName.special";
  do {
    const char = stream.next();
    if (char === "\\" && stream.eol()) state.continued = true;
    if (char === "," && matches(stream, /^\s*(?:#.*)?$/u)) state.heading = false;
  } while (!stream.eol() && !matches(stream, /^\s/u) && !matches(stream, PLACEHOLDER));
  return state.style;
};

/** Splits tokens as Caddy does in `caddyconfig/caddyfile/lexer.go`. */
export const caddyfile: CodemirrorLanguage.StreamParser<State> = {
  name: "caddyfile",
  startState: () => ({
    depth: 0,
    opens: true,
    heading: false,
    bare: false,
    continued: false,
    style: null,
    quote: null,
    heredoc: null,
  }),
  token: (stream, state) => {
    if (state.heredoc !== null) return readHeredoc(stream, state, state.heredoc);
    if (state.quote !== null) return readQuoted(stream, state);
    if (stream.sol()) startLine(state);
    if (stream.eatSpace()) return null;
    const starts = stream.sol() || /\s/u.test(stream.string.charAt(stream.pos - 1));
    return (starts ? readStart(stream, state) : undefined) ?? readRest(stream, state);
  },
  blankLine: startLine,
  indent: ({ depth, quote, heredoc }, after, { unit }) =>
    quote !== null || heredoc !== null
      ? null
      : Math.max(0, depth - (/^\s*\}/u.test(after) ? 1 : 0)) * unit,
  languageData: { commentTokens: { line: "#" }, indentOnInput: /^\s*\}$/u },
};
