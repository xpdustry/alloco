/**
 * One unit's recent metrics samples, as a circular buffer of `Float64Array` rows: appending and
 * expiring are O(1) and retain no object per sample, since `MetricsLoop` keeps an hour of 2-second
 * samples for every unit.
 */
import type { Ids } from "@alloco/contract";

export interface Sample {
  readonly runId: Ids.RunId;
  readonly sampledAt: number;
  readonly intervalMs: number;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  readonly rxBytesTotal: number;
  readonly txBytesTotal: number;
  readonly readBytesTotal: number;
  readonly writtenBytesTotal: number;
}

export interface Rollup {
  readonly bucket: number;
  readonly cpuNanos: number;
  readonly memoryBytesMax: number;
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly readBytes: number;
  readonly writtenBytes: number;
}

const MINUTE_MS = 60_000;
const NANOS_PER_MILLI = 1_000_000;

export const bucketOf = (at: number) => Math.floor(at / MINUTE_MS) * MINUTE_MS;

const AT = 0;
const INTERVAL = 1;
const CPU = 2;
const MEMORY = 3;
const RX = 4;
const TX = 5;
const READ = 6;
const WRITTEN = 7;
const COLUMNS = 8;

/** A counter's growth since the previous sample; a decrease means it reset, so all of it is new. */
const grown = (now: number, before: number) => (now < before ? now : now - before);

/** One column of the row starting at `at`. */
const cell = (rows: Float64Array, at: number, column: number) => rows[at + column] ?? 0;

export class SampleRing {
  private rows: Float64Array;
  private runIds: Array<Ids.RunId | undefined>;
  private head = 0;
  private count = 0;
  /** The last expired sample, so the oldest kept one still knows its counters' growth. */
  private readonly expiredRow = new Float64Array(COLUMNS);
  private expiredRunId: Ids.RunId | undefined;

  constructor(capacity: number) {
    const slots = Math.max(1, Math.ceil(capacity));
    this.rows = new Float64Array(slots * COLUMNS);
    this.runIds = Array.from({ length: slots });
  }

  get size() {
    return this.count;
  }

  private get capacity() {
    return this.runIds.length;
  }

  private slot(index: number) {
    return (this.head + index) % this.capacity;
  }

  /** Doubles when samples arrive faster than the ring was sized for, keeping their order. */
  private grow() {
    const rows = new Float64Array(this.rows.length * 2);
    const runIds = Array.from<Ids.RunId | undefined>({ length: this.capacity * 2 });
    for (let index = 0; index < this.count; index++) {
      const from = this.slot(index);
      rows.set(this.rows.subarray(from * COLUMNS, (from + 1) * COLUMNS), index * COLUMNS);
      runIds[index] = this.runIds[from];
    }
    this.rows = rows;
    this.runIds = runIds;
    this.head = 0;
  }

  push(sample: Sample) {
    if (this.count === this.capacity) this.grow();
    const slot = this.slot(this.count);
    this.rows.set(
      [
        sample.sampledAt,
        sample.intervalMs,
        sample.cpuCores,
        sample.memoryBytes,
        sample.rxBytesTotal,
        sample.txBytesTotal,
        sample.readBytesTotal,
        sample.writtenBytesTotal,
      ],
      slot * COLUMNS,
    );
    this.runIds[slot] = sample.runId;
    this.count++;
  }

  /** Drops samples taken at or before `cutoff`, oldest first. */
  expireThrough(cutoff: number) {
    while (this.count > 0 && cell(this.rows, this.head * COLUMNS, AT) <= cutoff) {
      this.expiredRow.set(this.rows.subarray(this.head * COLUMNS, (this.head + 1) * COLUMNS));
      this.expiredRunId = this.runIds[this.head];
      this.runIds[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.count--;
    }
  }

  /** Kept samples taken at or after `since`, oldest first. */
  samples(since: number): Array<Sample> {
    const samples: Array<Sample> = [];
    for (let index = 0; index < this.count; index++) {
      const slot = this.slot(index);
      const at = slot * COLUMNS;
      const runId = this.runIds[slot];
      if (runId === undefined || cell(this.rows, at, AT) < since) continue;
      samples.push({
        runId,
        sampledAt: cell(this.rows, at, AT),
        intervalMs: cell(this.rows, at, INTERVAL),
        cpuCores: cell(this.rows, at, CPU),
        memoryBytes: cell(this.rows, at, MEMORY),
        rxBytesTotal: cell(this.rows, at, RX),
        txBytesTotal: cell(this.rows, at, TX),
        readBytesTotal: cell(this.rows, at, READ),
        writtenBytesTotal: cell(this.rows, at, WRITTEN),
      });
    }
    return samples;
  }

  /**
   * One rollup per minute bucket strictly between `after` and `before`, oldest first. Counters
   * grow from the previous sample of the same run; a run's first sample counts in full.
   */
  rollups(after: number, before: number): Array<Rollup> {
    const buckets = new Map<number, Rollup>();
    for (let index = 0; index < this.count; index++) {
      const slot = this.slot(index);
      const at = slot * COLUMNS;
      const bucket = bucketOf(cell(this.rows, at, AT));
      if (bucket <= after || bucket >= before) continue;
      const previous = this.slot(index - 1);
      const [base, baseAt, baseRunId] =
        index === 0
          ? [this.expiredRow, 0, this.expiredRunId]
          : [this.rows, previous * COLUMNS, this.runIds[previous]];
      const sameRun = baseRunId === this.runIds[slot];
      const growth = (column: number) =>
        sameRun
          ? grown(cell(this.rows, at, column), cell(base, baseAt, column))
          : cell(this.rows, at, column);
      const sum = buckets.get(bucket);
      buckets.set(bucket, {
        bucket,
        cpuNanos:
          (sum?.cpuNanos ?? 0) +
          cell(this.rows, at, CPU) * cell(this.rows, at, INTERVAL) * NANOS_PER_MILLI,
        memoryBytesMax: Math.max(sum?.memoryBytesMax ?? 0, cell(this.rows, at, MEMORY)),
        rxBytes: (sum?.rxBytes ?? 0) + growth(RX),
        txBytes: (sum?.txBytes ?? 0) + growth(TX),
        readBytes: (sum?.readBytes ?? 0) + growth(READ),
        writtenBytes: (sum?.writtenBytes ?? 0) + growth(WRITTEN),
      });
    }
    return Array.from(buckets.values(), (rollup) => ({
      ...rollup,
      cpuNanos: Math.round(rollup.cpuNanos),
    }));
  }
}
