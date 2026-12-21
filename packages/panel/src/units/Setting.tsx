import type { Capability } from "../api/capabilities.ts";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";

export function EditSetting({
  label,
  gate,
  onClick,
  disabled,
}: {
  readonly label: string;
  readonly gate: Capability;
  readonly onClick: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <GatedButton
      gate={gate}
      disabled={disabled === true}
      size="sm"
      aria-label={label}
      onClick={onClick}
    >
      <Icon name="edit" />
      Edit
    </GatedButton>
  );
}
