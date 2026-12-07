/** Fixed chunk size for resumable uploads; every part except the last has this exact length. */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

export interface Progress {
  readonly offset: number;
  readonly totalBytes: number;
  readonly completed: boolean;
}

export interface Part {
  readonly index: number;
  readonly name: string;
  readonly offset: number;
  readonly bytes: number;
}

const partName = (index: number) => `part-${index}`;

export const partOf = (offset: number, chunkBytes = UPLOAD_CHUNK_BYTES) =>
  partName(Math.floor(offset / chunkBytes));

export const partPlan = (
  totalBytes: number,
  chunkBytes = UPLOAD_CHUNK_BYTES,
): ReadonlyArray<Part> => {
  const count = Math.ceil(totalBytes / chunkBytes);
  return Array.from({ length: count }, (_, index) => ({
    index,
    name: partName(index),
    offset: index * chunkBytes,
    bytes: index < count - 1 ? chunkBytes : totalBytes - chunkBytes * index,
  }));
};

export const checkChunk = (
  progress: Progress,
  offset: number,
  length: number,
  chunkBytes = UPLOAD_CHUNK_BYTES,
): string | undefined => {
  if (progress.completed) return "the upload is already complete";
  if (offset !== progress.offset) return `Resume the upload at byte ${progress.offset}`;
  const end = offset + length;
  if (end > progress.totalBytes)
    return `Chunk exceeds the declared upload size of ${progress.totalBytes} bytes`;
  return length === chunkBytes || (end === progress.totalBytes && length > 0)
    ? undefined
    : `Send ${chunkBytes} bytes per chunk, or the remaining bytes for the final chunk`;
};

export const checkPart = (part: Part, length: number): string | undefined =>
  length === part.bytes
    ? undefined
    : `Upload part ${part.index} has ${length} bytes. Expected ${part.bytes}.`;

export const checkWhole = (progress: Progress): string | undefined =>
  progress.offset === progress.totalBytes
    ? undefined
    : `${progress.totalBytes - progress.offset} bytes are still missing`;
