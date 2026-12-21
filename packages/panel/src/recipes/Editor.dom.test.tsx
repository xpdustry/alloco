import { QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { json, press, setMobile, typed, until } from "../test/dom.ts";
import { TEMPLATE_HINT } from "../ui/codeTemplates.ts";
import { draftOf, type Draft } from "./draft.ts";
import { RecipeEditorView, type Saving } from "./Editor.tsx";
import { useRecipeEditor, type Seed } from "./model.ts";

const SAVING: Saving = {
  label: "Save",
  pending: false,
  error: null,
  blocked: null,
  save: () => undefined,
};

interface From {
  readonly seed?: Seed;
  readonly copied?: ReadonlyArray<string>;
  /** Ask the node, as someone who may save. */
  readonly nodeChecks?: boolean;
  readonly saving?: Partial<Saving>;
  /** The text another tab saves, loaded over this one. */
  readonly outside?: string;
  /** A newer saved revision, arriving under an unchanged draft. */
  readonly saved?: string;
}

function Harness({
  base,
  text,
  from,
}: {
  readonly base: string;
  readonly text: string;
  readonly from: From;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(text));
  const [savedBase, setSavedBase] = useState(base);
  const editor = useRecipeEditor({
    base: savedBase,
    draft,
    onDraft: setDraft,
    readOnly: false,
    nodeChecks: from.nodeChecks ?? false,
    seed: from.seed,
  });
  const { outside } = from;
  return (
    <>
      <pre data-draft hidden>
        {draft.text}
      </pre>
      {outside === undefined ? null : (
        <button type="button" data-outside hidden onClick={() => setDraft(draftOf(outside))} />
      )}
      {from.saved === undefined ? null : (
        <button
          type="button"
          data-saved
          hidden
          onClick={() => {
            setSavedBase(from.saved ?? "");
            setDraft(draftOf(from.saved ?? ""));
          }}
        />
      )}
      <RecipeEditorView
        editor={editor}
        label="Recipe YAML"
        saving={{ ...SAVING, copied: from.copied, ...from.saving }}
        onDiscard={null}
      />
    </>
  );
}

/** The draft's text, as the editor would save it. */
const shown = () => document.body.querySelector("[data-draft]")?.textContent ?? "";

const RECIPE = `slug: db
name: Database
runtime:
  image: postgres:18
  user: { uid: 999, gid: 999 }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
install:
  - name: Prepare
    shell:
      script: |
        echo one
        echo two
`;

let root: Root | null = null;

const mount = async (base: string, text: string, from: From = {}) => {
  setMobile(false);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <Harness base={base} text={text} from={from} />
      </QueryClientProvider>,
    ),
  );
};

const button = (name: RegExp) =>
  [...document.body.querySelectorAll("button")].find((each) => name.test(each.textContent ?? ""));

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');

const field = (path: string) => {
  const input = document.body.querySelector<HTMLInputElement>(`[data-path="${path}"] input`);
  if (!input) throw new Error(`no field at ${path}`);
  return input;
};

const key = (target: Element, name: string) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

const crlf = (text: string) => text.replaceAll("\n", "\r\n");

const PAPER = `slug: paper
name: Paper
runtime:
  image: eclipse-temurin:25-jre
ports:
  - { name: game, containerPort: 25565 }
readiness:
  doneLine: ")! For help, type"
  timeoutMs: 300000
`;

describe("recipe editor", () => {
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows a generated secret as ticked: its value is a length, not true", async () => {
    await mount(RECIPE, RECIPE);
    await press(button(/^POSTGRES_PASSWORD/u));
    await until(() => expect(dialog()).not.toBeNull());
    const generate = [...(dialog()?.querySelectorAll("label") ?? [])].find((label) =>
      label.textContent?.startsWith("Generate a random value"),
    );
    const box = generate?.querySelector('[role="checkbox"]');
    expect(box?.getAttribute("aria-checked")).toBe("true");
    expect(
      dialog()?.querySelector<HTMLInputElement>(
        '[data-path="variables.POSTGRES_PASSWORD.generate.length"] input',
      )?.value,
    ).toBe("32");
  });

  it("writes the icon picked, and takes it out again for the suggested one", async () => {
    await mount(RECIPE, RECIPE);
    await press(button(/^Name/u));
    const icon = (label: string) =>
      document.body.querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${label}"]`);
    expect(icon("Suggested from the name")?.checked).toBe(true);
    // The built-in recipes' marks are folded away until asked for.
    expect(icon("Database")).not.toBeNull();
    expect(icon("Valkey")).toBeNull();
    await press(button(/^Built-in recipe icons$/u));
    await press(icon("Valkey"));
    expect(draftOf(shown()).root["icon"]).toBe("valkey");
    await press(icon("Suggested from the name"));
    expect(draftOf(shown()).root).not.toHaveProperty("icon");
  });

  it("reviews a changed script line by line", async () => {
    await mount(RECIPE, RECIPE.replace("echo two", "echo three\n        echo four"));
    await press(button(/^Review and save$/u));
    await until(() => expect(dialog()).not.toBeNull());
    const changes = dialog()?.querySelector('[aria-label="Changes"]');
    const lines = [...(changes?.querySelectorAll(".whitespace-pre") ?? [])].map(
      (line) => line.textContent,
    );
    expect(lines).toEqual(["echo one", "echo two", "echo three", "echo four"]);
    expect(changes?.textContent).toContain("2 lines added, 1 removed");
  });

  it("takes a newly added item back out when its sheet closes still empty", async () => {
    await mount(RECIPE, RECIPE);
    await press(button(/^Add port$/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(shown()).toContain("ports:");
    await press(button(/^Done$/u));
    await until(() => expect(shown()).toBe(RECIPE));

    await press(button(/^Add port$/u));
    await until(() => expect(dialog()).not.toBeNull());
    const number = dialog()?.querySelector<HTMLInputElement>(
      '[data-path="ports.0.containerPort"] input',
    );
    if (!number) throw new Error("the port sheet has no number field");
    await typed(number, "5432");
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    expect(shown()).toContain("ports:\n  - { name: game, containerPort: 5432 }\n");
  });

  it("shows a server draft's problems at once, and names what it copied in the review", async () => {
    const drafted = RECIPE.replace("image: postgres:18", 'image: ""');
    const problems = [
      { path: ["runtime", "image"], message: "Expected a value with a length of at least 1" },
      ...Array.from({ length: 98 }, (_, index) => ({
        path: [`extra${index}`],
        message: "Expected no excess property",
      })),
      { path: [], message: "and 7 more problems" },
    ];
    await mount("", drafted, {
      seed: { text: drafted, problems },
      copied: ["Variable MOTD's value.", "The command."],
    });
    // Shown before anything is touched: the node checked this text as it drafted it.
    expect(button(/^Container/u)?.textContent).toContain("Fill this in.");
    await press(button(/^Review and create$/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.textContent).toContain("Fix these 106 problems before saving.");
    expect(dialog()?.textContent).toContain("And 7 more problems.");
    const copied = dialog()?.querySelector('[aria-label="Copied as written"]');
    expect([...(copied?.querySelectorAll("li") ?? [])].map((item) => item.textContent)).toEqual([
      "Variable MOTD's value.",
      "The command.",
    ]);
  });

  it("writes a CRLF file again with CRLF, keeping only the comment at the top", async () => {
    const text = crlf("# top\nslug: paper\nname:   Paper   # dropped\nruntime:\n  image: a\n");
    await mount(text, text);
    await press(button(/^Name/u));
    await until(() => expect(dialog()).not.toBeNull());
    await typed(field("name"), "Paper 2");
    expect(shown()).toBe(crlf("# top\nslug: paper\nname: Paper 2\nruntime: { image: a }\n"));
  });

  it("says in the YAML that form edits rewrite it", async () => {
    await mount(RECIPE, RECIPE);
    await press(button(/^YAML$/u));
    expect(document.body.textContent).toContain(
      "Form edits rewrite the YAML. Only the comment at the top is kept.",
    );
  });

  it("writes into a half-written map, and points a field the YAML holds otherwise to the YAML", async () => {
    await mount("", "slug: s\nname: x\nruntime:\n");
    await press(button(/^Container/u));
    await until(() => expect(dialog()).not.toBeNull());
    await typed(field("runtime.image"), "a");
    expect(shown()).toBe("slug: s\nname: x\nruntime: { image: a }\n");
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await mount("", "slug: s\nname: x\nruntime: 5\n");
    await press(button(/^Container/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.textContent).toContain("The YAML holds something other than fields here");
    expect(dialog()?.querySelector('[data-path="runtime.image"]')).toBeNull();
    expect(shown()).toBe("slug: s\nname: x\nruntime: 5\n");
  });

  it("keeps the review, and the draft as sent, while a new recipe is being created", async () => {
    await mount("", RECIPE, { saving: { pending: true } });
    await press(button(/^Review and create$/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(button(/^Keep editing$/u)?.hasAttribute("disabled")).toBe(true);
    await key(dialog() ?? document.body, "Escape");
    expect(dialog()).not.toBeNull();
  });

  it("keeps a renamed new variable through Escape, and takes an untouched one back out", async () => {
    await mount(RECIPE, RECIPE);
    await press(button(/^Add variable$/u));
    await until(() => expect(dialog()).not.toBeNull());
    const name = field("variables.NEW_VARIABLE");
    await typed(name, "SOME_OPTIONAL");
    await key(name, "Escape");
    await until(() => expect(dialog()).toBeNull());
    expect(shown()).toContain("  SOME_OPTIONAL: {}\n");
    await until(() =>
      expect(document.activeElement?.getAttribute("data-row")).toBe("variables.SOME_OPTIONAL"),
    );
    await press(button(/^Add variable$/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    expect(shown()).not.toContain("NEW_VARIABLE");
    await until(() => expect(document.activeElement?.getAttribute("data-add")).toBe("variables"));
  });

  it("keeps focus in the name of a variable renamed with Enter", async () => {
    await mount(RECIPE, RECIPE);
    await press(button(/^Add variable$/u));
    await until(() => expect(dialog()).not.toBeNull());
    const name = field("variables.NEW_VARIABLE");
    await act(async () => name.focus());
    await typed(name, "WORLD_SIZE");
    await key(name, "Enter");
    expect(shown()).toContain("  WORLD_SIZE: {}\n");
    // The same field, not a new one: the dialog takes focus when the focused field goes.
    expect(field("variables.WORLD_SIZE")).toBe(name);
    expect(document.activeElement).toBe(name);
  });

  it("shows an option called none as the default it is", async () => {
    const text =
      `${RECIPE}  AUTH_MODE: { type: choice, options: [none, token], default: none }\n`.replace(
        "install:\n  - name: Prepare\n    shell:\n      script: |\n        echo one\n        echo two\n",
        "",
      );
    await mount(text, text);
    await press(button(/^AUTH_MODE/u));
    await until(() => expect(dialog()).not.toBeNull());
    const select = dialog()?.querySelector(
      '[data-path="variables.AUTH_MODE.default"] [data-slot="select-trigger"]',
    );
    expect(select?.textContent).toBe("none");
  });

  it("lets a valid draft save when its check fails, and aborts the check of older text", async () => {
    const signals: Array<AbortSignal> = [];
    let answer: "hang" | "fail" = "hang";
    vi.stubGlobal("fetch", async (request: Request) => {
      signals.push(request.signal);
      if (answer === "fail") return json({ title: "Unavailable", status: 503 }, 503);
      return new Promise<Response>(() => undefined);
    });
    const text = RECIPE;
    await mount(RECIPE, text, {
      nodeChecks: true,
      seed: {
        text,
        problems: [{ path: ["install"], message: "steps run in a volume: declare one" }],
      },
    });
    expect(document.body.textContent).toContain("Install steps run in a volume.");
    await press(button(/^Name/u));
    await until(() => expect(dialog()).not.toBeNull());
    await typed(field("name"), "Database 2");
    await until(() => expect(signals).toHaveLength(1), 2000);
    answer = "fail";
    await typed(field("name"), "Database 3");
    await until(() => expect(signals[0]?.aborted).toBe(true), 2000);
    await until(() => expect(signals).toHaveLength(2), 2000);
    await press(button(/^Done$/u));
    await until(() =>
      expect(document.body.textContent).toContain("Could not check with the node."),
    );
    await press(button(/^Review and save$/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(button(/^Save$/u)?.hasAttribute("disabled")).toBe(false);
  });

  it("opens the sheet a problem's Show names, from the YAML too, and focuses its field", async () => {
    const drafted = RECIPE.replace("image: postgres:18", 'image: ""');
    await mount("", drafted, {
      seed: {
        text: drafted,
        problems: [
          { path: ["runtime", "image"], message: "Expected a value with a length of at least 1" },
        ],
      },
    });
    await press(button(/^YAML$/u));
    await press(button(/^Review and create$/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(document.body.querySelector('[aria-label="Show Image"]'));
    await until(() => expect(dialog()?.textContent).toContain("Container"));
    await until(() => expect(document.activeElement).toBe(field("runtime.image")));
  });

  it("closes a sheet whose item another tab removed", async () => {
    const without = RECIPE.replace(
      "variables:\n  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }\n",
      "",
    );
    await mount(RECIPE, RECIPE, { outside: without });
    await press(button(/^POSTGRES_PASSWORD/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(document.body.querySelector("[data-outside]"));
    await until(() => expect(dialog()).toBeNull());
    expect(shown()).toBe(without);
  });

  it("says when only the final line break changed", async () => {
    await mount(RECIPE, RECIPE.trimEnd());
    await press(button(/^Review and save$/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.textContent).toContain("Only the final line break is removed.");
  });

  it("opens a new recipe's review on a summary, the YAML folded", async () => {
    await mount("", RECIPE);
    await press(button(/^Review and create$/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.textContent).toContain(
      "Database, a new game server recipe running postgres:18, with 1 variable, 0 ports, 0 volumes, 1 install step.",
    );
    expect(button(/^The YAML$/u)?.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows what a legacy wait holds, and why the node will refuse it", async () => {
    await mount(PAPER, PAPER);
    await press(button(/^Ready when/u));
    await until(() => expect(dialog()).not.toBeNull());
    const wait = field("readiness.timeoutMs");
    expect(wait.value).toBe("300");
    await typed(wait, "abc");
    expect(draftOf(shown()).root["readiness"]).toMatchObject({ timeoutMs: "abc" });
    expect(field("readiness.timeoutMs").value).toBe("abc");
    expect(field("readiness.timeoutMs").getAttribute("aria-invalid")).toBe("true");
    expect(dialog()?.textContent).toContain("Use a whole number.");
  });

  it("keeps the draft and says so where the edit was made when the form cannot write it", async () => {
    // Written out by the form, these 6,000 items take more YAML tokens than the node reads.
    const text = `${RECIPE}description: x\ncmd: [${Array(6000).fill("a").join(",")}]\n`;
    await mount(text, text);
    await press(button(/^Name/u));
    await until(() => expect(dialog()).not.toBeNull());
    await typed(field("name"), "Renamed");
    await until(() =>
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
        "The change was not made: make it in the YAML editor.",
      ),
    );
    expect(shown()).toBe(text);
    expect(field("name").value).toBe("Database");
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("YAML editor");
    await press(button(/^Open YAML$/u));
    await until(() => expect(document.body.querySelector('[role="alert"]')).toBeNull());
  });

  it("asks the node about no text past 256 KiB, counted in bytes", async () => {
    const asked: Array<string> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      asked.push(new URL(request.url).pathname);
      return json({ problems: [] });
    });
    // 140,000 characters, each two bytes: past the limit in bytes, not in characters.
    const text = `${RECIPE}description: ${"é".repeat(140_000)}\n`;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await mount(RECIPE, text, { nodeChecks: true });
      expect(document.body.textContent).toContain("Keep the recipe to 256 KiB.");
      // Past the pause after typing, when a check would go.
      await act(async () => vi.advanceTimersByTime(1000));
      expect(asked).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a value of several lines a box of lines, and sends what one line cannot show to the YAML", async () => {
    const text = `slug: s
name: n
runtime:
  image: a
  workingDir: "/data\\nmore"
variables:
  MESSAGE:
    default: |- # keep lines
      part one
      part two
  MODE:
    type: choice
    options: ["a\\nb", "c"]
`;
    await mount(text, text);
    await press(button(/^MESSAGE/u));
    await until(() => expect(dialog()).not.toBeNull());
    const box = dialog()?.querySelector<HTMLTextAreaElement>(
      '[data-path="variables.MESSAGE.default"] textarea',
    );
    if (!box) throw new Error("a default of two lines has no box of lines");
    expect(box.value).toBe("part one\npart two");
    await typed(box, "part one\npart two!");
    const message = () => draftOf(shown()).root["variables"];
    expect(message()).toMatchObject({ MESSAGE: { default: "part one\npart two!" } });
    expect(shown()).toContain("    default: |-\n      part one\n      part two!\n");
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    await press(button(/^MODE/u));
    await until(() => expect(dialog()).not.toBeNull());
    const options = dialog()?.querySelector('[data-path="variables.MODE.options"]');
    expect(options?.querySelector("textarea")).toBeNull();
    expect(options?.textContent).toContain("An option here spans lines");
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    await press(button(/^Container/u));
    await until(() => expect(dialog()).not.toBeNull());
    const folder = dialog()?.querySelector('[data-path="runtime.workingDir"]');
    expect(folder?.querySelector("input")).toBeNull();
    expect(folder?.textContent).toContain("This value spans lines");
    expect(draftOf(shown()).root["runtime"]).toEqual({ image: "a", workingDir: "/data\nmore" });
  });

  it("puts back the text from before Add when the new item's sheet closes untouched", async () => {
    const text = "slug: s\nname: n\nvariables: {} # filled by ops\nports: [] # deliberately none\n";
    await mount(text, text);
    await press(button(/^Add a variable/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    expect(shown()).toBe(text);
    await press(button(/^Add port$/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    expect(shown()).toBe(text);
  });

  it("moves a step with a comment between steps, staying on its sheet", async () => {
    const text =
      "slug: s\nname: n\ninstall: [{name: one, shell: {script: a}}, # after one\n  {name: two, shell: {script: b}}]\n";
    await mount(text, text);
    await press(button(/^1\. one/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(button(/^Later$/u));
    expect(dialog()?.querySelector("h2")?.textContent).toBe("one");
    expect(draftOf(shown()).root["install"]).toEqual([
      { name: "two", shell: { script: "b" } },
      { name: "one", shell: { script: "a" } },
    ]);
    expect(dialog()?.textContent).not.toContain("Open YAML");
    await typed(field("install.1.name"), "first");
    expect(shown()).toContain("  - name: first\n");
  });

  it("edits legacy HTTP ports with the network exposure choices", async () => {
    const text = "slug: s\nname: n\nports: [{ name: web, containerPort: 8080, http: true }]\n";
    await mount(text, text);
    await press(button(/^Port\s*web /u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(button(/^Domain \(HTTP\)$/u)?.getAttribute("aria-pressed")).toBe("true");
    for (const [label, exposure] of [
      [/^Private$/u, "private"],
      [/^Public port$/u, "public"],
      [/^Domain \(HTTP\)$/u, "http"],
    ] as const) {
      await press(button(label));
      expect(draftOf(shown()).root["ports"]).toEqual([
        { name: "web", containerPort: 8080, exposure },
      ]);
    }
  });

  it("closes a port's sheet when a newer saved revision moves the ports under it", async () => {
    const ports = (names: ReadonlyArray<string>) =>
      `slug: s\nname: n\nports:\n${names.map((name, index) => `  - { name: ${name}, containerPort: ${index + 1} }\n`).join("")}`;
    await mount(ports(["p0", "p1", "p2"]), ports(["p0", "p1", "p2"]), {
      saved: ports(["p1", "p2"]),
    });
    await press(button(/^Port\s*p1 /u));
    await until(() => expect(dialog()?.querySelector("h2")?.textContent).toBe("Port p1"));
    await press(document.body.querySelector("[data-saved]"));
    await until(() => expect(dialog()).toBeNull());
  });

  it("keeps a default the options lack, lists each option once, and hints only what the node does", async () => {
    const text = `slug: s
name: n
variables:
  LEVEL: { type: choice, options: [easy, hard, hard], default: normal }
  MOTD: { description: Message }
managedFiles:
  - { target: /data/a.txt, content: x }
`;
    await mount(text, text);
    await press(button(/^LEVEL/u));
    await until(() => expect(dialog()).not.toBeNull());
    const trigger = dialog()?.querySelector<HTMLElement>(
      '[data-path="variables.LEVEL.default"] [data-slot="select-trigger"]',
    );
    expect(trigger?.textContent).toBe("normal, not one of the options");
    await press(trigger ?? null);
    await until(() =>
      expect(document.body.querySelectorAll('[role="option"]').length).toBeGreaterThan(0),
    );
    expect(
      [...document.body.querySelectorAll('[role="option"]')].map((each) => each.textContent),
    ).toEqual(["No default", "easy", "hard", "normal, not one of the options"]);
    await key(document.activeElement ?? document.body, "Escape");
    expect(shown()).toBe(text);
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await mount(text, text);
    await press(button(/^MOTD/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.textContent).not.toContain("${{");
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    await press(button(/^File/u));
    await until(() => expect(dialog()).not.toBeNull());
    expect(dialog()?.textContent).toContain(TEMPLATE_HINT);
    expect(
      [...(dialog()?.querySelectorAll('[role="checkbox"]') ?? [])].map(
        (each) => each.closest("[data-path]")?.getAttribute("data-path") ?? null,
      ),
    ).toEqual(["managedFiles.0.executable"]);
  });

  it("takes out the option deleted", async () => {
    const text =
      "slug: s\nname: n\nvariables:\n  MODE:\n    type: choice\n    options:\n      - alpha\n      - beta # keep on beta\n";
    await mount(text, text);
    await press(button(/^MODE/u));
    await until(() => expect(dialog()).not.toBeNull());
    const options = dialog()?.querySelector('[data-path="variables.MODE.options"]');
    // An empty row is only on screen: the YAML waits for what goes in it.
    await press(
      [...(options?.querySelectorAll("button") ?? [])].find(
        (each) => each.textContent === "Add option",
      ),
    );
    expect(options?.querySelectorAll("input")).toHaveLength(3);
    expect(shown()).toBe(text);
    await press(options?.querySelector('[aria-label="Remove option 1"]'));
    expect(shown()).toBe(
      "slug: s\nname: n\nvariables:\n  MODE:\n    type: choice\n    options: [ beta ]\n",
    );
  });

  it("keeps an option of one space while another is edited", async () => {
    const text = `slug: s\nname: n\nvariables:\n  MODE:\n    type: choice\n    options: [" ", easy, "hard, really"]\n`;
    await mount(text, text);
    await press(button(/^MODE/u));
    await until(() => expect(dialog()).not.toBeNull());
    const easy = dialog()?.querySelector<HTMLInputElement>('[aria-label="Option 2"]');
    if (!easy) throw new Error("no second option");
    await typed(easy, "easier");
    expect(shown()).toContain('options: [ " ", easier, "hard, really" ]');
  });

  it("edits a command written with a comment inside it", async () => {
    const text =
      "slug: s\nname: n\nruntime:\n  image: alpine\n  user: {uid: 1000, gid: 1000}\n  cmd: [sh, # run shell\n    -c, echo]\n";
    await mount(text, text);
    await press(button(/^Container/u));
    await until(() => expect(dialog()).not.toBeNull());
    await typed(field("runtime.cmd"), "bash -x echo");
    expect(field("runtime.cmd").value).toBe("bash -x echo");
    expect(shown()).toContain("  cmd: [ bash, -x, echo ]\n");
    expect(shown()).not.toContain("# run shell");
  });

  it("sends a default to the YAML when the options it chooses from are", async () => {
    const text =
      'slug: s\nname: n\nvariables:\n  MODE: { type: choice, options: ["a\\nb", "a b"] }\n';
    await mount(text, text);
    await press(button(/^MODE/u));
    await until(() => expect(dialog()).not.toBeNull());
    const fallback = dialog()?.querySelector('[data-path="variables.MODE.default"]');
    expect(fallback?.querySelector('[data-slot="select-trigger"]')).toBeNull();
    expect(fallback?.textContent).toContain("Open YAML");
  });

  it("ties a checkbox's problem to the checkbox", async () => {
    await mount(RECIPE, RECIPE, {
      seed: {
        text: RECIPE,
        problems: [
          { path: ["variables", "POSTGRES_PASSWORD", "secret"], message: "must stay a secret" },
        ],
      },
    });
    await press(button(/^POSTGRES_PASSWORD/u));
    await until(() => expect(dialog()).not.toBeNull());
    const box = dialog()?.querySelector(
      '[data-path="variables.POSTGRES_PASSWORD.secret"] [role="checkbox"]',
    );
    const described = box?.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(described)?.textContent).toBe("Must stay a secret.");
  });

  it("refuses Add port on a non-list ports map with a visible warning", async () => {
    const text = "slug: s\nname: n\nports: {}\n";
    await mount(text, text);
    await press(button(/^Add port$/u));
    await until(() =>
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("YAML editor"),
    );
    expect(dialog()).toBeNull();
    expect(shown()).toBe(text);
  });

  it("keeps the current step sheet open when moving, removing, or renaming is refused", async () => {
    const text = `slug: db
name: Database
runtime:
  image: alpine
  cmd: [${Array(6000).fill("a").join(",")}]
variables:
  FOO: {}
install:
  - name: First
    shell: { script: echo 1 }
  - name: Second
    shell: { script: echo 2 }
`;
    await mount(text, text);
    await press(button(/^1\. First/u));
    await until(() => expect(dialog()).not.toBeNull());
    await press(button(/^Later$/u));
    await until(() =>
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("YAML editor"),
    );
    expect(dialog()?.textContent).toContain("Step 1 of 2");
    await press(button(/^Remove First$/u));
    expect(dialog()).not.toBeNull();
    expect(shown()).toBe(text);
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    await press(button(/^FOO/u));
    await until(() => expect(dialog()).not.toBeNull());
    const nameInput = dialog()?.querySelector<HTMLInputElement>(
      '[data-path="variables.FOO"] input',
    );
    if (!nameInput) throw new Error("no variable name input");
    await typed(nameInput, "BAR");
    await key(nameInput, "Enter");
    await until(() => expect(nameInput.value).toBe("FOO"));
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("YAML editor");
    expect(shown()).toBe(text);
  });

  it("does not resurrect a cleared refusal banner when the draft returns to the earlier text", async () => {
    const text = "slug: s\nname: Alpha\nports: {}\n";
    await mount(text, text);
    await press(button(/^Add port$/u));
    await until(() =>
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("YAML editor"),
    );
    await press(button(/^Name/u));
    await until(() => expect(dialog()).not.toBeNull());
    await typed(field("name"), "Beta");
    await until(() => expect(dialog()?.querySelector('[role="alert"]')).toBeNull());
    await typed(field("name"), "Alpha");
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
    await press(button(/^Done$/u));
    await until(() => expect(dialog()).toBeNull());
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });
});
