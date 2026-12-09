import { describe, expect, it } from "vitest";

import { hostPortProblem, portDraftProblem, EMPTY_PORT } from "../projects/portDraft.ts";
import { rangeProblem, typedRange } from "./ports.ts";

describe("adding a port range", () => {
  it("takes an empty end port as the single start port", () => {
    expect(typedRange("4190", "")).toEqual({ fromPort: 4190, toPort: 4190 });
    expect(typedRange("4190", " ")).toEqual({ fromPort: 4190, toPort: 4190 });
    expect(typedRange("25565", "25600")).toEqual({ fromPort: 25_565, toPort: 25_600 });
    expect(typedRange("", "")).toBeNull();
    expect(typedRange("", "25600")).toBeNull();
    expect(typedRange("25600", "25565")).toBeNull();
    expect(typedRange("0", "")).toBeNull();
  });

  it("stays quiet until something is wrong", () => {
    expect(rangeProblem("", "")).toBeNull();
    expect(rangeProblem("4190", "")).toBeNull();
    expect(rangeProblem("", "25600")).toBe("Enter a start port.");
    expect(rangeProblem("25600", "25565")).toBe(
      "End port must be greater than or equal to start port.",
    );
    expect(rangeProblem("4190", "65536")).toBe("Ports must be between 1 and 65535.");
    expect(rangeProblem("1.5", "")).toBe("Ports must be between 1 and 65535.");
  });
});

describe("port bounds", () => {
  it("read the same on a server's ports as on an organisation's ranges", () => {
    const ranges = [{ fromPort: 25_565, toPort: 25_600 }];
    expect(hostPortProblem("70000", ["tcp"], ranges, [])).toBe(
      "Public port must be between 1 and 65535.",
    );
    expect(portDraftProblem({ ...EMPTY_PORT, container: "0" }, ranges, [])).toBe(
      "Container port must be between 1 and 65535.",
    );
  });
});
