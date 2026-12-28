export const script = (lines: ReadonlyArray<string>) => `${lines.join("\n")}\n`;

export const verifiedScript = (markers: ReadonlyArray<string>, listings: ReadonlyArray<string>) =>
  markers.every((marker, i) => listings[i]?.includes(marker) === true)
    ? script(listings)
    : undefined;
