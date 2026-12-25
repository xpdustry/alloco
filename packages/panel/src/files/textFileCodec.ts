export interface TextEncoding {
  readonly bom: boolean;
  readonly eol: "\n" | "\r\n";
}

interface TextContent extends TextEncoding {
  readonly kind: "text";
  readonly text: string;
}

interface OpaqueContent {
  readonly kind: "opaque";
  readonly reason: string;
}

export type FileContent = TextContent | OpaqueContent;

const BOM = "\uFEFF";
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const opaque = (reason: string): OpaqueContent => ({ kind: "opaque", reason });

const NOT_UTF8 = opaque(
  "This file is not valid UTF-8 text. Editing it here would corrupt its bytes.",
);
const BINARY = opaque("This file contains binary data.");
const MIXED_ENDINGS = opaque(
  "This file uses mixed line endings. Editing it here would alter them.",
);

const decodeStrict = (bytes: AllowSharedBufferSource) => {
  try {
    return strict.decode(bytes);
  } catch {
    return null;
  }
};

const textOf = (decoded: string): FileContent => {
  const bom = decoded.startsWith(BOM);
  const body = bom ? decoded.slice(BOM.length) : decoded;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const text = body.replaceAll("\r\n", "\n");
  if (text.includes("\r") || text.replaceAll("\n", eol) !== body) return MIXED_ENDINGS;
  return { kind: "text", text, bom, eol };
};

export const decodeTextFile = (bytes: AllowSharedBufferSource): FileContent => {
  const decoded = decodeStrict(bytes);
  if (decoded === null) return NOT_UTF8;
  return decoded.includes("\u0000") ? BINARY : textOf(decoded);
};

export const encodeTextFile = ({ bom, eol }: TextEncoding, text: string) =>
  new TextEncoder().encode(`${bom ? BOM : ""}${text.replaceAll("\n", eol)}`);
