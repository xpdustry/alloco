import { assert, describe, it } from "@effect/vitest";

import * as EnvFile from "./EnvFile.ts";

/**
 * Lines Docker Compose (v5.3.1) and the `dotenv` package (17.4.2) were both run on: what alloco
 * sets, as `[key, value]` pairs, or the problem it refuses the file with. Where the two disagree
 * the file is refused, or read as the line comment of `EnvFile.ts` says.
 */
const CASES: ReadonlyArray<
  readonly [string, string, ReadonlyArray<readonly [string, string]> | string]
> = [
  ["plain", "A=1\n", [["A", "1"]]],
  ["spaces around =", "A = 1\n", [["A", "1"]]],
  ["tab around =", "A\t=\t1\n", [["A", "1"]]],
  ["leading spaces", "  A=1\n", [["A", "1"]]],
  ["leading tab", "\tA=1\n", [["A", "1"]]],
  ["export space", "export A=1\n", [["A", "1"]]],
  ["export tab", "export\tA=1\n", [["A", "1"]]],
  ["export twice spaces", "export   A=1\n", [["A", "1"]]],
  ["empty value", "A=\n", [["A", ""]]],
  [
    "empty value trailing blank",
    "A= \nB=2\n",
    [
      ["A", ""],
      ["B", "2"],
    ],
  ],
  ["trailing spaces", "A=1   \n", [["A", "1"]]],
  ["inner spaces", "A=two words\n", [["A", "two words"]]],
  ["hash in value", "PASSWORD=hunter#2\n", [["PASSWORD", "hunter#2"]]],
  ["hash after space", "A=foo #c\n", [["A", "foo"]]],
  ["hash after tab", "A=foo\t#c\n", [["A", "foo"]]],
  [
    "hash at value start",
    "A=#x\n",
    "line 1: a value that starts with # is a comment to some tools and not to others; quote it",
  ],
  [
    "hash after = space",
    "A= #x\n",
    "line 1: a value that starts with # is a comment to some tools and not to others; quote it",
  ],
  ["comment line", "# c\nA=1\n", [["A", "1"]]],
  ["indented comment", "  # c\nA=1\n", [["A", "1"]]],
  ["blank lines", "\n\nA=1\n\n", [["A", "1"]]],
  [
    "crlf",
    "A=1\r\nB=2\r\n",
    [
      ["A", "1"],
      ["B", "2"],
    ],
  ],
  ["bom", "\ufeffA=1\n", [["A", "1"]]],
  ["no trailing newline", "A=1", [["A", "1"]]],
  ["double quoted", 'A="x y"\n', [["A", "x y"]]],
  ["single quoted", "A='x y'\n", [["A", "x y"]]],
  ["backtick", "A=`x y`\n", [["A", "x y"]]],
  ["double hash inside", 'A="a # b"\n', [["A", "a # b"]]],
  ["single hash inside", "A='a # b'\n", [["A", "a # b"]]],
  ["double escapes n", 'A="a\\nb"\n', [["A", "a\nb"]]],
  ["double escapes t", 'A="a\\tb"\n', [["A", "a\tb"]]],
  ["double escapes r", 'A="a\\rb"\n', [["A", "a\rb"]]],
  ["double escaped quote", 'A="he said \\"hi\\""\n', [["A", 'he said "hi"']]],
  ["double escaped backslash", 'A="c:\\\\dir"\n', [["A", "c:\\dir"]]],
  [
    "double unknown escape",
    'A="a\\qb"\n',
    'line 1: double quotes know only the escapes \\n \\r \\t \\" and \\\\; put the value in single quotes to keep a backslash',
  ],
  [
    "double escaped dollar",
    'A="a\\$b"\n',
    'line 1: double quotes know only the escapes \\n \\r \\t \\" and \\\\; put the value in single quotes to keep a backslash',
  ],
  ["single backslash n", "A='a\\nb'\n", [["A", "a\\nb"]]],
  [
    "single escaped quote",
    "A='it\\'s'\n",
    "line 1 has more than a comment after its closing quote",
  ],
  ["unquoted backslash n", "A=a\\nb\n", [["A", "a\\nb"]]],
  ["unquoted quote inside", "A=it's\n", [["A", "it's"]]],
  ["unquoted double inside", 'A=say"hi"\n', [["A", 'say"hi"']]],
  [
    "text after closing double",
    'A="x"y\n',
    "line 1 has more than a comment after its closing quote",
  ],
  [
    "text after closing single",
    "A='x' y\n",
    "line 1 has more than a comment after its closing quote",
  ],
  ["comment after closing double", 'A="x" # c\n', [["A", "x"]]],
  ["hash right after closing", 'A="x"#c\n', [["A", "x"]]],
  ["unclosed double", 'A="x\nB=2\n', "line 1 opens a quote that never closes"],
  ["unclosed single", "A='x\n", "line 1 opens a quote that never closes"],
  [
    "multiline double",
    'A="l1\nl2"\nB=2\n',
    [
      ["A", "l1\nl2"],
      ["B", "2"],
    ],
  ],
  [
    "multiline single",
    "A='l1\nl2'\nB=2\n",
    [
      ["A", "l1\nl2"],
      ["B", "2"],
    ],
  ],
  [
    "multiline with key line",
    'A="l1\nB=inner\nl3"\nC=3\n',
    [
      ["A", "l1\nB=inner\nl3"],
      ["C", "3"],
    ],
  ],
  [
    "pem",
    'KEY="-----BEGIN KEY-----\nabc\n-----END KEY-----"\n',
    [["KEY", "-----BEGIN KEY-----\nabc\n-----END KEY-----"]],
  ],
  ["duplicate", "A=1\nA=2\n", "line 2 sets the same name as line 1"],
  ["lowercase key", "a=1\n", [["a", "1"]]],
  [
    "key with dash",
    "my-key=1\n",
    "line 1: a name takes up to 128 letters, digits and _, and does not start with a digit",
  ],
  [
    "key with dot",
    "my.key=1\n",
    "line 1: a name takes up to 128 letters, digits and _, and does not start with a digit",
  ],
  [
    "key starts digit",
    "1A=1\n",
    "line 1: a name takes up to 128 letters, digits and _, and does not start with a digit",
  ],
  ["key underscore", "_A=1\n", [["_A", "1"]]],
  ["no equals", "JUSTTEXT\n", "line 1 is not KEY=VALUE"],
  ["equals first", "=1\n", "line 1 is not KEY=VALUE"],
  ["colon form", "A: 1\n", "line 1 is not KEY=VALUE"],
  ["value with equals", "A=b=c\n", [["A", "b=c"]]],
  [
    "nbsp before key",
    "\u00a0A=1\n",
    "line 1: only spaces and tabs count as blanks; remove the other one, or quote the value",
  ],
  ["nbsp in value", "A=x\u00a0y\n", [["A", "x\u00a0y"]]],
  [
    "nbsp after value",
    "A=x\u00a0\n",
    "line 1: only spaces and tabs count as blanks; remove the other one, or quote the value",
  ],
  [
    "vtab before key",
    "\u000bA=1\n",
    "line 1: only spaces and tabs count as blanks; remove the other one, or quote the value",
  ],
  [
    "formfeed after =",
    "A=\f1\n",
    "line 1: only spaces and tabs count as blanks; remove the other one, or quote the value",
  ],
  [
    "em space key",
    "A\u2003=1\n",
    "line 1: only spaces and tabs count as blanks; remove the other one, or quote the value",
  ],
  [
    "dollar brace unquoted",
    "B=2\nA=${B}\n",
    "line 2: Docker Compose expands $ here; put the value in single quotes to keep it as written",
  ],
  [
    "dollar name unquoted",
    "B=2\nA=$B\n",
    "line 2: Docker Compose expands $ here; put the value in single quotes to keep it as written",
  ],
  [
    "dollar in double",
    'B=2\nA="${B}"\n',
    "line 2: Docker Compose expands $ here; put the value in single quotes to keep it as written",
  ],
  [
    "dollar in single",
    "B=2\nA='${B}'\n",
    [
      ["B", "2"],
      ["A", "${B}"],
    ],
  ],
  [
    "double dollar",
    "A=pa$$word\n",
    "line 1: Docker Compose expands $ here; put the value in single quotes to keep it as written",
  ],
  [
    "lone dollar end",
    "A=cost$\n",
    "line 1: Docker Compose expands $ here; put the value in single quotes to keep it as written",
  ],
  ["proto key", "__proto__=1\n", [["__proto__", "1"]]],
  ["export only", "export\n", "line 1 is not KEY=VALUE"],
  ["export no value", "export A\n", "line 1 is not KEY=VALUE"],
  ["quote mid unquoted", 'A=a"b\n', [["A", 'a"b']]],
  ["empty quotes", 'A=""\n', [["A", ""]]],
  ["empty single", "A=''\n", [["A", ""]]],
  ["spaces inside quotes kept", 'A="  x  "\n', [["A", "  x  "]]],
  ["space before quote", 'A= "x"\n', [["A", "x"]]],
  ["unicode value", "A=h\u00e9llo\u2713\n", [["A", "h\u00e9llo\u2713"]]],
  ["tab in value", "A=a\tb\n", [["A", "a\tb"]]],
  [
    "cr only line ends",
    "A=1\rB=2\r",
    'line 1 holds a carriage return alone; end lines with \\n or \\r\\n, and write one in a value as "\\r"',
  ],
];

const read = (text: string) => {
  const parsed = EnvFile.parse(text);
  return parsed._tag === "Problem"
    ? parsed.problem
    : parsed.entries.map(({ key, value }) => [key, value] as const);
};

/** The problem, checked to quote nothing of the file. */
const problem = (text: string) => {
  const parsed = EnvFile.parse(text);
  assert.strictEqual(parsed._tag, "Problem");
  const said = parsed._tag === "Problem" ? parsed.problem : "";
  assert.notInclude(said, "s3cret");
  return said;
};

describe("cli/api/EnvFile", () => {
  it("reads each line as Compose and dotenv agree, and refuses where they do not", () => {
    for (const [name, text, expected] of CASES) assert.deepStrictEqual(read(text), expected, name);
  });

  it("names a line it cannot read by number, never by its text", () => {
    assert.strictEqual(problem("A=1\ns3cret\n"), "line 2 is not KEY=VALUE");
    assert.strictEqual(problem('A=1\n\nB="s3cret\n'), "line 3 opens a quote that never closes");
    assert.strictEqual(problem("A=s3cret\nB=2\nA=3\n"), "line 3 sets the same name as line 1");
    assert.strictEqual(
      problem('A="s3cret\nmore" s3cret\n'),
      "line 2 has more than a comment after its closing quote",
    );
    assert.include(problem("my-s3cret=1\n"), "line 1: a name takes");
    assert.include(problem('A="s3cret\\x"\n'), "line 1: double quotes know only");
  });

  it("counts lines past a blank value and a quoted one that spans lines", () => {
    assert.strictEqual(problem("KEY= \nKEY=2\n"), "line 2 sets the same name as line 1");
    assert.strictEqual(problem("export\tA=1\nA=2\n"), "line 2 sets the same name as line 1");
    assert.strictEqual(
      problem('A="1\n2\n3"\nB=s3cret\nB=1\n'),
      "line 5 sets the same name as line 4",
    );
  });

  it("refuses a value alloco cannot hold, naming its line and key", () => {
    const long = "x".repeat(65_537);
    assert.strictEqual(
      problem(`A=1\nBIG=${long}\n`),
      "line 2: the value of BIG is longer than 65,536 characters",
    );
    assert.deepStrictEqual(read(`BIG=${"x".repeat(65_536)}`), [["BIG", "x".repeat(65_536)]]);
  });

  it("drops no variable after a carriage return alone, in a comment or past one", () => {
    const said = "carriage return alone";
    assert.include(problem("A=1\n# s3cret\rB=2\r"), `line 2 holds a ${said}`);
    assert.include(problem("A=1 # s3cret\rB=2\r"), `line 1 holds a ${said}`);
    assert.include(problem("A='1\rs3cret'\n"), `line 1 holds a ${said}`);
    assert.deepStrictEqual(read('A="1\\r2"\r\n'), [["A", "1\r2"]]);
  });

  it("refuses a NUL byte, which would keep the server from starting", () => {
    assert.strictEqual(
      problem("A=1\nB=s3\0cret\n"),
      "line 2 holds a NUL byte, which no variable can",
    );
    assert.include(EnvFile.refusalOf("A", "s3\0cret") ?? "", "the value of A holds a NUL byte");
  });

  // A pattern that goes back over them takes minutes, past the time a test has.
  it("reads long runs of blanks in one pass", () => {
    const run = " ".repeat(400_000);
    assert.include(problem(`A=a${run}b\n`), "longer than 65,536");
    assert.include(problem(`${run}x\n`), "line 1 is not KEY=VALUE");
    assert.include(problem(`A${run}x\n`), "line 1 is not KEY=VALUE");
    assert.deepStrictEqual(read(`${run}A${run}=${run}b${run}\n`), [["A", "b"]]);
  });

  it("reads a line of other blanks as no blank line", () => {
    assert.include(problem("A=1\n\u00a0\nB=2\n"), "line 2: only spaces and tabs count as blanks");
  });

  it("refuses a file that sets nothing", () => {
    assert.strictEqual(problem(""), "the file sets no variables");
    assert.strictEqual(problem("# only a comment\n\n"), "the file sets no variables");
  });
});
