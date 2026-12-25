import * as Str from "effect/String";

/** The `http(s)://` origin `address` names, or `undefined` when it names anything more. */
export const bareOrigin = (address: string) => {
  const trimmed = Str.trim(address);
  const url = URL.parse(trimmed);
  const bad =
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    /[?#]/u.test(trimmed);
  return bad ? undefined : url.origin;
};
