import { useState } from "react";

import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { Announcer } from "../ui/Announcer.tsx";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Imprime } from "../ui/Imprime.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Pills } from "../ui/Pills.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tabs } from "../ui/Tabs.tsx";
import { Toaster } from "../ui/Toaster.tsx";
import { Controls, Feedback, Foundations } from "./Examples.tsx";
import { MobilePreview } from "./MobilePreview.tsx";
import { Preview } from "./Preview.tsx";
import { mindustry, projects } from "./samples.ts";

const palettes = [
  { value: "bissap", label: "Bissap" },
  { value: "braise", label: "Braise" },
  { value: "lagune", label: "Lagune" },
  { value: "obsidian", label: "Warm Obsidian" },
] as const;
const pages = [
  { id: "preview", label: "Preview" },
  { id: "foundations", label: "Foundations" },
  { id: "controls", label: "Controls" },
  { id: "feedback", label: "Feedback" },
] as const;
type Page = (typeof pages)[number]["id"];

const widths = ["320", "390", "430"].map((value) => ({ value, label: value + " px" }));

function PhonePreview({ src }: { readonly src: string }) {
  const [width, setWidth] = useState("390");
  return (
    <aside data-phone-preview="" aria-label="Phone preview">
      <Pills label="Phone width" value={width} choices={widths} onChange={setWidth} />
      <iframe
        key={src}
        title="Mobile playground"
        width={width}
        height={width === "320" ? 640 : 844}
        src={src}
      />
    </aside>
  );
}

const initial = new URLSearchParams(window.location.search);
const embedded = initial.has("phone");
const applyPalette = (value: string) => {
  if (value === "obsidian") document.documentElement.removeAttribute("data-imprime");
  else document.documentElement.dataset["imprime"] = value;
};
const requested = palettes.find((p) => p.value === initial.get("palette"));
if (embedded && requested) applyPalette(requested.value);

export function Playground() {
  const [compare, setCompare] = useState(false);
  const [project, setProject] = useState(() =>
    projects.find((p) => p.id === initial.get("project")),
  );
  const [page, setPage] = useState<Page>(
    () => pages.find((p) => p.id === initial.get("page"))?.id ?? "preview",
  );
  const mobile = useIsMobile();
  const [palette, setPalette] = useState(
    () => document.documentElement.dataset["imprime"] ?? "obsidian",
  );
  const changePalette = (next: string) => {
    applyPalette(next);
    setPalette(next);
  };
  const showPhone = compare && !mobile;
  const src =
    "?" + new URLSearchParams({ phone: "1", page, project: project?.id ?? "", palette }).toString();
  const examples = (
    <>
      {page === "foundations" ? <Foundations /> : null}
      {page === "controls" ? <Controls /> : null}
      {page === "feedback" ? <Feedback /> : null}
    </>
  );
  if (mobile) {
    const menu = (
      <Menu
        label="Playground settings"
        align="end"
        trigger="P"
        entries={[
          ...pages.map(({ id, label }) => ({
            key: id,
            label: id === "preview" ? "Fleet" : label,
            current: page === id && (id !== "preview" || !project),
            onSelect: () => {
              if (id === "preview") setProject(undefined);
              setPage(id);
              window.scrollTo(0, 0);
            },
          })),
          ...palettes.map(({ value, label }) => ({
            key: value,
            label,
            group: "palette",
            current: palette === value,
            onSelect: () => changePalette(value),
          })),
        ]}
      />
    );
    return (
      <>
        {page === "preview" ? (
          <MobilePreview
            key={project?.id ?? "fleet"}
            project={project}
            onChange={setProject}
            menu={menu}
          />
        ) : (
          <main>
            <Imprime>
              <div data-phone-mast="">
                <button
                  type="button"
                  data-phone-back=""
                  className="focus-ring"
                  aria-label="Back to preview"
                  onClick={() => setPage("preview")}
                >
                  <Icon name="chevronLeft" />
                </button>
                <h1 className="flex-1 text-2xl font-heading tracking-heading">
                  {pages.find((p) => p.id === page)?.label}
                </h1>
                {menu}
              </div>
            </Imprime>
            <div id="playground">{examples}</div>
          </main>
        )}
        <Announcer />
        <Toaster />
      </>
    );
  }
  return (
    <div data-comparing={showPhone}>
      <header data-lab-header="">
        <div className="flex items-center justify-between gap-2">
          <AllocoLogo open />
          <div className="flex items-center gap-4">
            {" "}
            <Pills label="Palette" choices={palettes} value={palette} onChange={changePalette} />
            {embedded ? null : (
              <Button
                onClick={() => setCompare(!compare)}
                aria-pressed={showPhone}
                variant={showPhone ? "secondary" : "outline"}
              >
                <Icon name="smartphone" />
                Phone preview
              </Button>
            )}
          </div>
        </div>
      </header>
      <div data-examples-layout="">
        <main id="playground">
          <Imprime
            projectId={page === "preview" ? (project ?? mindustry).id : undefined}
            className="rounded-xl"
          >
            <div className="grid gap-1 px-5 py-5 sm:px-7 sm:py-7">
              <h1 className="text-xl font-heading tracking-heading sm:text-3xl">
                Component playground
              </h1>
              <p className="text-sm text-muted-foreground">Simulated server data</p>
            </div>
          </Imprime>
          <Tabs items={pages} value={page} onChange={setPage} label="Playground sections" />
          {page === "preview" ? (
            <Preview project={project ?? mindustry} onChange={setProject} />
          ) : null}
          {examples}
        </main>
        {showPhone ? <PhonePreview src={src} /> : null}
      </div>
      <Announcer />
      <Toaster />
    </div>
  );
}
