import type { PortExposure } from "./recipeFacts.ts";
import { getIn, type Json, listAt, type Obj, textAt } from "./recipeText.ts";

/** Reads a draft that may not be valid yet, unlike `recipeFactsOf`. */
export const portExposureOf = (root: Obj, port: Json | undefined): PortExposure => {
  const exposure = textAt(port, ["exposure"]);
  if (exposure === "private" || exposure === "http" || exposure === "public") return exposure;
  if (getIn(port, ["http"]) === true) return "http";
  if (root["kind"] === "app") return "private";
  const besideHttp = listAt(root, ["ports"]).some(
    (other) =>
      getIn(other, ["containerPort"]) === getIn(port, ["containerPort"]) &&
      (getIn(other, ["http"]) === true || textAt(other, ["exposure"]) === "http"),
  );
  return textAt(port, ["protocol"]) === "udp" && besideHttp ? "private" : "public";
};
