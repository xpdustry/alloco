import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as BoundedBody from "@alloco/core/http/BoundedBody.ts";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpClientResponse } from "effect/http/HttpClientResponse";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { EngineBadRequest, EngineError, EngineNotFound, registryTimeout } from "../EngineErrors.ts";
import type { EngineShape, RegistryAuth } from "../EngineTypes.ts";
import * as Oci from "./Oci.ts";

const OPERATION = "resolve image";
const MAX_TOKEN_BYTES = 256 * BoundedBody.KiB;
const MAX_REDIRECTS = 5;
const DOCKER_HUB_REGISTRY = "registry-1.docker.io";
const TOKEN_HOSTS: Readonly<Record<string, string>> = {
  [DOCKER_HUB_REGISTRY]: "auth.docker.io",
  "registry.gitlab.com": "gitlab.com",
};
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/u;

/** The host containerd and alloco both ask for a reference's registry. */
export const hostOf = ({ domain }: ImageReference.ImageReference) =>
  domain === ImageReference.DOCKER_HUB ? DOCKER_HUB_REGISTRY : domain;

const isTrusted = (url: URL, from: string) =>
  url.protocol === "https:" ||
  (url.protocol === "http:" && LOOPBACK.test(url.host) && LOOPBACK.test(from));

export const parseReference = (operation: string, ref: string) =>
  Effect.fromResult(
    Result.mapError(ImageReference.parse(ref), (detail) =>
      EngineBadRequest.make({ operation, detail: `${ref} is not an image reference: ${detail}` }),
    ),
  );

const QUOTED = /"(?:[^"\\]|\\.)*"/u.source;
const FIELD = String.raw`[\w-]+\s*=\s*(?:${QUOTED}|[^\s,"]+)`;
const CHALLENGE = new RegExp(
  String.raw`(?:^|,)\s*(?<scheme>[A-Za-z][\w-]*)(?=\s|$)(?<fields>(?:\s*,?\s*${FIELD})*)`,
  "gu",
);

/** The fields of each scheme's challenge in a `WWW-Authenticate` header (RFC 9110, 11.6.1). */
export const challengesOf = (header: string): ReadonlyMap<string, ReadonlyMap<string, string>> =>
  new Map(
    Array.from(header.matchAll(CHALLENGE), ({ groups }) => [
      (groups?.["scheme"] ?? "").toLowerCase(),
      new Map(
        Array.from((groups?.["fields"] ?? "").matchAll(new RegExp(FIELD, "gu")), ([field]) => {
          const at = field.indexOf("=");
          const value = field.slice(at + 1).trim();
          return [
            field.slice(0, at).trim().toLowerCase(),
            value.startsWith('"') ? value.slice(1, -1).replaceAll(/\\(.)/gu, "$1") : value,
          ];
        }),
      ),
    ]),
  );

const decodeToken = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      token: Schema.optionalKey(Schema.String),
      access_token: Schema.optionalKey(Schema.String),
    }),
  ),
);

type Request = HttpClientRequest.HttpClientRequest;
type Authorize = (request: Request) => Request;

const refused = (detail: string, status?: number) =>
  EngineError.make({ operation: OPERATION, detail, ...(status === undefined ? {} : { status }) });

const basicOf =
  ({ username, password }: RegistryAuth): Authorize =>
  (request) =>
    HttpClientRequest.basicAuth(request, username, password);

export const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  /** Credentials stay behind when a redirect leaves the origin. */
  const follow = Effect.fnUntraced(function* (
    request: Request,
    authorize: Authorize,
    redirects = MAX_REDIRECTS,
  ): Effect.fn.Return<
    { readonly response: HttpClientResponse; readonly isFromRegistry: boolean },
    EngineError
  > {
    const response = yield* Effect.mapError(client.execute(authorize(request)), ({ message }) =>
      refused(`the registry failed: ${message}`),
    );
    const location = response.headers["location"];
    if (response.status < 300 || response.status >= 400 || location === undefined) {
      return { response, isFromRegistry: true };
    }
    const origin = new URL(request.url);
    const next = URL.parse(location, request.url);
    if (next === null || !isTrusted(next, origin.host) || redirects === 0) {
      return yield* refused("the registry redirected somewhere alloco does not follow");
    }
    const isSameOrigin = next.origin === origin.origin;
    const moved = HttpClientRequest.setUrl(request, next);
    const answer = yield* follow(moved, isSameOrigin ? authorize : identity, redirects - 1);
    return { ...answer, isFromRegistry: answer.isFromRegistry && isSameOrigin };
  });

  const tokenOf = Effect.fnUntraced(function* (
    challenge: ReadonlyMap<string, string>,
    reference: ImageReference.ImageReference,
    auth: RegistryAuth | undefined,
  ) {
    const registry = hostOf(reference);
    const realm = URL.parse(challenge.get("realm") ?? "");
    if (realm === null || !isTrusted(realm, registry)) {
      return yield* refused("the address of the registry's token service does not use HTTPS");
    }
    const isOwn =
      realm.hostname === new URL(`https://${registry}`).hostname ||
      realm.host === TOKEN_HOSTS[registry];
    if (auth !== undefined && !isOwn) {
      return yield* refused(
        `the registry ${registry} asked for the password to be sent to ${realm.host}. alloco only sends it to the registry's own host`,
      );
    }
    const service = challenge.get("service");
    if (service !== undefined) realm.searchParams.set("service", service);
    realm.searchParams.set("scope", `repository:${reference.path}:pull`);
    const request = HttpClientRequest.acceptJson(HttpClientRequest.get(realm));
    const { response } = yield* follow(request, auth === undefined ? identity : basicOf(auth));
    const { status } = response;
    if (status !== 200) {
      return yield* refused(`the registry's token service refused with ${status}`, status);
    }
    const answer = yield* BoundedBody.readText(response, MAX_TOKEN_BYTES).pipe(
      Effect.flatMap(decodeToken),
      Effect.mapError(({ message }) => refused(`the registry's token is unreadable: ${message}`)),
    );
    const token = answer.token ?? answer.access_token;
    if (token !== undefined) return token;
    return yield* refused("the registry's token service sent no token");
  });

  /**
   * Asks the registry which manifest `ref` names. It is the index of a multi-platform image, as a
   * pull stores it.
   */
  const digestOf = Effect.fn("Registry.resolveImage")(function* (ref: string, auth?: RegistryAuth) {
    const reference = yield* parseReference(OPERATION, ref);
    const host = hostOf(reference);
    const scheme = LOOPBACK.test(host) ? "http" : "https";
    const version = reference.digest ?? reference.tag ?? "latest";
    const manifest = `${scheme}://${host}/v2/${reference.path}/manifests/${version}`;
    let authorize: Authorize = identity;

    const ask = Effect.fnUntraced(function* (method: "HEAD" | "GET") {
      const request = HttpClientRequest.accept(
        HttpClientRequest.make(method)(manifest),
        Arr.join([...Oci.INDEX_TYPES, ...Oci.MANIFEST_TYPES], ", "),
      );
      let answer = yield* follow(request, authorize);
      if (answer.response.status === 401 && answer.isFromRegistry) {
        const challenges = challengesOf(answer.response.headers["www-authenticate"] ?? "");
        const bearer = challenges.get("bearer");
        if (bearer !== undefined) {
          const token = yield* tokenOf(bearer, reference, auth);
          authorize = HttpClientRequest.bearerToken(token);
        } else if (auth !== undefined && challenges.has("basic")) authorize = basicOf(auth);
        answer = yield* follow(request, authorize);
      }
      const { status } = answer.response;
      if (status === 200) return answer.response;
      return yield* status === 404
        ? EngineNotFound.make({ operation: OPERATION, kind: "image", id: ref })
        : refused(`the registry answered ${status} for ${ref}`, status);
    });

    const digest = (yield* ask("HEAD")).headers["docker-content-digest"];
    if (digest !== undefined && Oci.isDigest(digest)) return digest;
    const response = yield* ask("GET");
    const text = yield* Effect.mapError(
      BoundedBody.readText(response, Oci.MAX_DOCUMENT_BYTES),
      ({ message }) => refused(`the registry's manifest is unreadable: ${message}`),
    );
    return `sha256:${Crypto.sha256Hex(text)}`;
  });

  const resolveImage: EngineShape["resolveImage"] = (ref, auth) =>
    Effect.timeoutOrElse(digestOf(ref, auth), {
      duration: "2 minutes",
      orElse: () => Effect.fail(registryTimeout(OPERATION, "2 minutes")),
    });

  return { resolveImage };
});
