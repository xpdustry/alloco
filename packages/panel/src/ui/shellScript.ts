const PROFILE = /^\.(?:bashrc|bash_profile|bash_aliases|profile|zshrc|zprofile|zshenv)$/u;
const EXTENSION = /\.(?:sh|bash|zsh)$/iu;

export const shellName = (base: string) => EXTENSION.test(base) || PROFILE.test(base);

const SHELL = /^(?:sh|bash|zsh|dash|ash|ksh|mksh)$/u;
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** An explicit interpreter takes precedence over the filename, even for a .sh file. */
export const isShellScript = (path: string, content: string) => {
  if (!content.startsWith("#!")) return shellName(basename(path));
  const end = content.indexOf("\n");
  const [command = "", ...args] = content
    .slice(2, end < 0 ? undefined : end)
    .trim()
    .split(/\s+/u);
  const interpreter = basename(command);
  if (interpreter !== "env") return SHELL.test(interpreter);
  const program = args.find((arg) => !arg.startsWith("-") && !arg.includes("="));
  return program !== undefined && SHELL.test(basename(program));
};
