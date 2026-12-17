import { Pills } from "../ui/Pills.tsx";
import { carriesTcp, EXPOSURE_LABELS, type Exposure, type ProtocolChoice } from "./portDraft.ts";

export function PortExposure({
  label,
  protocol,
  value,
  disabled = false,
  onChange,
}: {
  readonly label: string;
  readonly protocol: ProtocolChoice;
  readonly value: Exposure;
  readonly disabled?: boolean;
  readonly onChange: (value: Exposure) => void;
}) {
  return (
    <Pills<Exposure>
      label={label}
      value={value}
      choices={[
        { value: "private", label: EXPOSURE_LABELS.private, disabled },
        { value: "http", label: EXPOSURE_LABELS.http, disabled: disabled || !carriesTcp(protocol) },
        { value: "public", label: EXPOSURE_LABELS.public, disabled },
      ]}
      onChange={onChange}
    />
  );
}
