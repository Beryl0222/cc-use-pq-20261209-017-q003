import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { digest, MAX_FILE, packet, PacketReader, type Packet, type Span } from "./wire.js";
import { END_OF_DAY, fields, key, record, whole } from "../custody/policy.js";

export type Move =
  | { kind: "receive"; box: string; wave: string; origin: string; stub: string }
  | { kind: "load"; box: string; run: string }
  | { kind: "unload"; box: string; run: string; tent: string }
  | { kind: "claim"; box: string; tent: string; stub: string }
  | { kind: "cancel"; box: string; origin: string };

export interface Header {
  batch: string;
  team: string;
  shift: string;
}

export interface Origin extends Span {
  input: string;
}

export type Entry = Move & { seq: number; at: number; evidence: Origin };

export interface Archive {
  input: string;
  header: Header | null;
  size: number;
  digest: string;
  rows: Entry[];
  faults: { code: string; evidence: Origin | null; information?: string }[];
  complete: boolean;
}

const MAX_ROWS = 80_000;
const MAX_ERRORS = 4_000;

function identity(data: Record<string, unknown>): Header {
  fields(data, ["kind", "version", "batch", "team", "shift"], "open");
  if (data.kind !== "open" || data.version !== 1) {
    throw new Error("archive must start with open record version 1");
  }
  return { batch: key(data.batch, "batch"), team: key(data.team, "team"), shift: key(data.shift, "shift") };
}

function movement(data: Record<string, unknown>, source: Origin): Entry {
  const box = key(data.box, "box");
  const at = whole(data.at, "timestamp", 0, END_OF_DAY - 1);
  const seq = whole(data.seq, "sequence", 1, MAX_ROWS);
  const common = { box, at, seq, evidence: source };
  const base = ["kind", "box", "at", "seq"];
  switch (data.kind) {
    case "receive":
      fields(data, [...base, "wave", "origin", "stub"], "receive");
      return { kind: "receive", ...common, wave: key(data.wave, "wave"), origin: key(data.origin, "origin"),
        stub: key(data.stub, "stub") };
    case "load":
      fields(data, [...base, "run"], "load");
      return { kind: "load", ...common, run: key(data.run, "run") };
    case "unload":
      fields(data, [...base, "run", "tent"], "unload");
      return { kind: "unload", ...common, run: key(data.run, "run"), tent: key(data.tent, "tent") };
    case "claim":
      fields(data, [...base, "tent", "stub"], "claim");
      return { kind: "claim", ...common, tent: key(data.tent, "tent"), stub: key(data.stub, "stub") };
    case "cancel":
      fields(data, [...base, "origin"], "cancel");
      return { kind: "cancel", ...common, origin: key(data.origin, "origin") };
    default:
      throw new Error("unsupported movement type");
  }
}

export class ArchiveReader {
  private header: Header | null = null;
  private readonly rows: Entry[] = [];
  private readonly faults: Archive["faults"] = [];
  private opened = false;
  private sealed = false;
  private count = 0;
  private lastTimestamp = 0;
  private size = 0;
  private readonly contents = createHash("sha256");
  private readonly inputHash = createHash("sha256");
  private readonly stream: PacketReader;
  private result: Archive | undefined;

  constructor(private readonly input: string) {
    this.stream = new PacketReader(message => this.consume(message));
  }

  private fault(code: string, evidence: Origin | null, cause?: unknown): void {
    if (this.faults.length === MAX_ERRORS) {
      throw new Error("too many broken records in " + this.input);
    }
    const information = cause instanceof Error ? cause.message : undefined;
    this.faults.push(information ? { code, evidence, information } : { code, evidence });
  }

  private seal(data: Record<string, unknown>, source: Origin): void {
    this.sealed = true;
    const actual = this.contents.digest("hex");
    try {
      fields(data, ["kind", "count", "rollup"], "seal");
      if (whole(data.count, "count", 0, MAX_ROWS) !== this.count) {
        this.fault("count", source);
      }
      if (data.rollup !== actual) {
        this.fault("rollup", source);
      }
    } catch (error) {
      this.fault("seal", source, error);
    }
  }

  private consume(event: Packet): void {
    const source = { input: this.input, ...event.span };
    const first = !this.opened;
    this.opened = true;
    if (event.kind === "fault") {
      this.fault(event.code, source);
      return;
    }
    if (this.sealed) {
      this.fault("after_seal", source);
      return;
    }
    let row: Record<string, unknown>;
    try {
      row = record(event.data, "record");
    } catch (error) {
      this.fault("schema", source, error);
      return;
    }
    if (first) {
      try {
        this.header = identity(row);
      } catch (error) {
        this.fault("open", source, error);
      }
      return;
    }
    if (row.kind === "seal") {
      this.seal(row, source);
      return;
    }
    this.count++;
    if (this.count > MAX_ROWS) {
      throw new Error("archive exceeds event limit");
    }
    this.contents.update(event.payload);
    try {
      const entry = movement(row, source);
      if (entry.seq !== this.count || entry.at < this.lastTimestamp) {
        this.fault("sequence", source);
      }
      this.lastTimestamp = Math.max(entry.at, this.lastTimestamp);
      this.rows.push(entry);
    } catch (error) {
      this.fault("movement", source, error);
    }
  }

  push(bytes: Buffer): void {
    if (this.result) {
      throw new Error("archive has been finalized");
    }
    this.stream.push(bytes);
    this.inputHash.update(bytes);
    this.size += bytes.length;
  }

  finish(): Archive {
    if (this.result) {
      return this.result;
    }
    this.stream.finish();
    if (!this.header) {
      this.fault("missing_open", null);
    }
    if (!this.sealed) {
      this.fault("missing_seal", null);
    }
    this.result = { input: this.input, header: this.header, size: this.size, digest: this.inputHash.digest("hex"),
      rows: this.rows, faults: this.faults, complete: this.faults.length === 0 };
    return this.result;
  }
}

export function encodeArchive(header: Header, values: unknown[]): Buffer {
  if (values.length > MAX_ROWS) {
    throw new Error("archive exceeds event limit");
  }
  const contents = createHash("sha256");
  const items = [packet({ kind: "open", version: 1, ...header })];
  let bytes = items[0].length;
  for (const value of values) {
    const actual = packet(value);
    bytes += actual.length;
    if (bytes > MAX_FILE) {
      throw new Error("archive exceeds byte limit");
    }
    const len = actual.readUInt32BE(4);
    contents.update(actual.subarray(8, 8 + len));
    items.push(actual);
  }
  items.push(packet({ kind: "seal", count: values.length, rollup: contents.digest("hex") }));
  const data = Buffer.concat(items);
  const reader = new ArchiveReader("encoded");
  reader.push(data);
  const checked = reader.finish();
  if (!checked.complete) {
    throw new Error("invalid supplied archive: " + checked.faults[0].code + " " + (checked.faults[0].information ?? ""));
  }
  return data;
}

export async function readArchive(input: string, path: string, width: number): Promise<Archive> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat({ bigint: true });
    if (!initial.isFile() || initial.size > BigInt(MAX_FILE)) {
      throw new Error("expected a regular archive within size limit");
    }
    const reader = new ArchiveReader(input);
    const stream = file.createReadStream({ highWaterMark: width, autoClose: false });
    for await (const value of stream) {
      reader.push(value as Buffer);
    }
    const output = reader.finish();
    const final = await file.stat({ bigint: true });
    if (final.size !== initial.size || final.mtimeNs !== initial.mtimeNs || final.ctimeNs !== initial.ctimeNs ||
        BigInt(output.size) !== initial.size) {
      throw new Error("archive changed during review: " + input);
    }
    return output;
  } finally {
    await file.close();
  }
}

export function checkOriginal(span: Origin, bytes: Buffer): void {
  if (span.upper - span.lower !== bytes.length || digest(bytes) !== span.digest) {
    throw new Error("referenced archive bytes differ");
  }
}
