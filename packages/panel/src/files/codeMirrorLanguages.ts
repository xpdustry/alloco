import type * as CodemirrorLanguage from "@codemirror/language";

const PROFILE = /^\.(?:bashrc|bash_profile|bash_aliases|profile|zshrc|zprofile|zshenv)$/u;

interface CodeLanguage {
  readonly name: string;
  readonly extensions?: ReadonlyArray<string>;
  readonly filename?: RegExp;
  readonly load: () => Promise<CodemirrorLanguage.LanguageSupport>;
}

const legacy = (load: () => Promise<CodemirrorLanguage.StreamParser<unknown>>) => () =>
  Promise.all([import("@codemirror/language"), load()]).then(
    ([{ LanguageSupport, StreamLanguage }, parser]) =>
      new LanguageSupport(StreamLanguage.define(parser)),
  );

const LANGUAGES: ReadonlyArray<CodeLanguage> = [
  {
    name: "Dockerfile",
    filename: /^(?:Docker|Container)file(?:\..+)?$|\.(?:docker|container)file$/iu,
    load: legacy(() =>
      import("@codemirror/legacy-modes/mode/dockerfile").then(({ dockerFile }) => dockerFile),
    ),
  },
  {
    name: "Caddyfile",
    extensions: ["caddyfile"],
    filename: /^Caddyfile(?:\..+)?$/iu,
    load: legacy(() => import("./caddyfile.ts").then(({ caddyfile }) => caddyfile)),
  },
  {
    name: "Alloy",
    extensions: ["alloy"],
    load: legacy(() => import("./alloy.ts").then(({ alloy }) => alloy)),
  },
  {
    name: "Nginx",
    filename: /nginx.*\.conf$/iu,
    load: legacy(() => import("@codemirror/legacy-modes/mode/nginx").then(({ nginx }) => nginx)),
  },
  {
    name: "Properties",
    extensions: ["cfg", "conf", "env", "ini", "properties"],
    filename: /^\.env(?:\..+)?$/u,
    load: legacy(() =>
      import("@codemirror/legacy-modes/mode/properties").then(({ properties }) => properties),
    ),
  },
  {
    name: "JSON",
    extensions: ["json", "json5", "jsonc", "map", "mcmeta"],
    load: () => import("@codemirror/lang-json").then(({ json }) => json()),
  },
  {
    name: "YAML",
    extensions: ["yaml", "yml"],
    load: () => import("@codemirror/lang-yaml").then(({ yaml }) => yaml()),
  },
  {
    name: "TOML",
    extensions: ["toml"],
    load: legacy(() => import("@codemirror/legacy-modes/mode/toml").then(({ toml }) => toml)),
  },
  {
    name: "Shell",
    extensions: ["bash", "ksh", "sh", "zsh"],
    filename: PROFILE,
    load: legacy(() => import("@codemirror/legacy-modes/mode/shell").then(({ shell }) => shell)),
  },
  {
    name: "XML",
    extensions: ["svg", "xml", "xsd", "xsl"],
    load: () => import("@codemirror/lang-xml").then(({ xml }) => xml()),
  },
  {
    name: "HTML",
    extensions: ["htm", "html", "xhtml"],
    load: () => import("@codemirror/lang-html").then(({ html }) => html()),
  },
  {
    name: "CSS",
    extensions: ["css"],
    load: () => import("@codemirror/lang-css").then(({ css }) => css()),
  },
  {
    name: "JavaScript",
    extensions: ["cjs", "js", "jsx", "mjs"],
    load: () =>
      import("@codemirror/lang-javascript").then(({ javascript }) => javascript({ jsx: true })),
  },
  {
    name: "TSX",
    extensions: ["tsx"],
    load: () =>
      import("@codemirror/lang-javascript").then(({ javascript }) =>
        javascript({ jsx: true, typescript: true }),
      ),
  },
  {
    name: "TypeScript",
    extensions: ["cts", "mts", "ts"],
    load: () =>
      import("@codemirror/lang-javascript").then(({ javascript }) =>
        javascript({ typescript: true }),
      ),
  },
  {
    name: "Markdown",
    extensions: ["markdown", "md", "mkd"],
    load: () => import("@codemirror/lang-markdown").then(({ markdown }) => markdown()),
  },
  {
    name: "SQL",
    extensions: ["sql"],
    load: () => import("@codemirror/lang-sql").then(({ sql }) => sql()),
  },
  {
    name: "Python",
    extensions: ["bzl", "py", "pyw"],
    load: () => import("@codemirror/lang-python").then(({ python }) => python()),
  },
  {
    name: "Java",
    extensions: ["java"],
    load: () => import("@codemirror/lang-java").then(({ java }) => java()),
  },
  {
    name: "Rust",
    extensions: ["rs"],
    load: () => import("@codemirror/lang-rust").then(({ rust }) => rust()),
  },
  {
    name: "Go",
    extensions: ["go"],
    load: () => import("@codemirror/lang-go").then(({ go }) => go()),
  },
  {
    name: "Lua",
    extensions: ["lua"],
    load: legacy(() => import("@codemirror/legacy-modes/mode/lua").then(({ lua }) => lua)),
  },
  {
    name: "C++",
    extensions: ["c", "c++", "cc", "cpp", "cxx", "h", "hh", "hpp", "hxx", "ino"],
    load: () => import("@codemirror/lang-cpp").then(({ cpp }) => cpp()),
  },
];

const extensionOf = (name: string) => /\.([^.]+)$/u.exec(name)?.[1]?.toLowerCase() ?? "";

export const languageOf = (path: string): CodeLanguage | null => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    LANGUAGES.find(({ filename }) => filename?.test(name) === true) ??
    LANGUAGES.find(({ extensions }) => extensions?.includes(extensionOf(name)) === true) ??
    null
  );
};
