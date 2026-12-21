import { ThemeSwatch } from "../navigation/ThemeMenu.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { Group } from "../ui/Group.tsx";
import { Pills } from "../ui/Pills.tsx";
import { palettes, savePalette, usePalette } from "../ui/theme.ts";

const THEMES = palettes.map(({ value, label }) => ({
  value,
  label,
  mark: <ThemeSwatch palette={value} />,
}));

/** How the panel looks to this person. The desktop's top bar has the same choice at hand. */
export function Appearance() {
  const palette = usePalette();
  return (
    <Group icon="palette" title="Appearance">
      <FieldRow label="Theme" description="Remembered in this browser.">
        <Pills label="Theme" value={palette} choices={THEMES} onChange={savePalette} />
      </FieldRow>
    </Group>
  );
}
