import { Flag, GlobalFlag } from "effect/cli";

export const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withMetavar("URL"),
    Flag.withDescription("Node URL (or ALLOCO_URL; default: stored login)"),
    Flag.optional,
  ),
});

export const Token = GlobalFlag.Setting("token")({
  flag: Flag.Redacted("token").pipe(
    Flag.withMetavar("SECRET"),
    Flag.withDescription("Agent token (or ALLOCO_TOKEN; default: stored login)"),
    Flag.optional,
  ),
});

export const Json = GlobalFlag.Setting("json")({
  flag: Flag.Boolean("json").pipe(
    Flag.withDescription("Print output as JSON in /v1 wire format"),
    Flag.withDefault(false),
  ),
});

export const all = [Server, Token, Json] as const;
