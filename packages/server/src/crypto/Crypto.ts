// oxlint-disable-next-line effecttsgo/node-builtin-import -- OpenSSL digests, HMAC, CSPRNG and timingSafeEqual have no Effect equivalent.
import * as NodeCrypto from "node:crypto";

export const sha256Hex = (data: string | Uint8Array): string =>
  typeof data === "string"
    ? NodeCrypto.createHash("sha256").update(data, "utf8").digest("hex")
    : NodeCrypto.createHash("sha256").update(data).digest("hex");

export const sha256Bytes = (data: string | Uint8Array): Uint8Array =>
  typeof data === "string"
    ? NodeCrypto.createHash("sha256").update(data, "utf8").digest()
    : NodeCrypto.createHash("sha256").update(data).digest();

export const sha256Stream = () => {
  const hash = NodeCrypto.createHash("sha256");
  return {
    update: (chunk: Uint8Array) => {
      hash.update(chunk);
    },
    digestHex: (): string => hash.digest("hex"),
  };
};

export const hmacSha256 = (key: Uint8Array | string, data: string): Uint8Array =>
  NodeCrypto.createHmac("sha256", key).update(data).digest();

export const hmacSha256Hex = (key: Uint8Array | string, data: string): string =>
  NodeCrypto.createHmac("sha256", key).update(data).digest("hex");

export const hmacSha256Base64Url = (key: Uint8Array | string, data: string): string =>
  NodeCrypto.createHmac("sha256", key).update(data).digest("base64url");

export const randomHex = (bytes: number): string => NodeCrypto.randomBytes(bytes).toString("hex");

export const randomBase64Url = (bytes: number): string =>
  NodeCrypto.randomBytes(bytes).toString("base64url");

export const equalDigest = (expected: Uint8Array, candidate: Uint8Array): boolean =>
  expected.length === candidate.length && NodeCrypto.timingSafeEqual(expected, candidate);

/** `length` characters picked evenly from `alphabet`. */
export const randomText = (alphabet: string, length: number): string =>
  Array.from({ length }, () => alphabet.charAt(NodeCrypto.randomInt(alphabet.length))).join("");
