import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { digest, MAX_FILE, packet, PacketReader, type Packet, type Span } from "./wire.js";
import { END_OF_DAY, fields, key, record, whole } from "../custody/policy.js";
import { canonical } from "../custody/canonical.js";

export type Move =
  | { kind: "receive"; box: string; wave: string; origin: string; stub: string }
  | { kind: "load"; box: string; run: string }
  | { kind: "unload"; box: string; run: string; tent: string }
  | { kind: "claim"; box: string; tent: string; stub: string }
  | { kind: "cancel"; box: string; origin: string };

export type MoveKind = Move["kind"];

/** How a logical action was transported on the wire: one action per frame,
 * or as one member of a terminal group packet carrying a member list. */
export type EncodingForm = "frames" | "group";

export interface Header {
  batch: string;
  team: string;
  shift: string;
}

export interface Origin extends Span {
  input: string;
}

export type Entry = Move & { seq: number; at: number; evidence: Origin; form: EncodingForm };

/** A reference to the complete original frame that carries the same handover
 * in another representation (single frame versus group packet). */
export interface EvidenceAlternative {
  input: string;
  form: EncodingForm;
  evidence: Origin;
}

export interface Archive {
  input: string;
  header: Header | null;
  size: number;
  digest: string;
  rows: Entry[];
  faults: { code: string; evidence: Origin | null; information?: string }[];
  complete: boolean;
  /** Encoding used by the detail records: plain one-action frames or at
   * least one grouped member-list packet. */
  form: EncodingForm;
  /** Number of detail frames (open and seal excluded). */
  frames: number;
  /** Number of logical action members expanded from the detail frames. */
  members: number;
}

/** Stable semantic view of one member, independent of its wire wrapping. */
export interface MemberSignature {
  seq: number;
  at: number;
  box: string;
  kind: MoveKind;
  params: Record<string, string>;
}

export interface MemberDifference {
  position: number;
  seq: number | null;
  fields: string[];
  base: MemberSignature | null;
  other: MemberSignature | null;
}

export interface GroupDescriptor {
  kind: "group";
  members: unknown[];
  [key: string]: unknown;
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

function movement(data: Record<string, unknown>, source: Origin, form: EncodingForm = "frames"): Entry {
  const box = key(data.box, "box");
  const at = whole(data.at, "timestamp", 0, END_OF_DAY - 1);
  const seq = whole(data.seq, "sequence", 1, MAX_ROWS);
  const common = { box, at, seq, evidence: source, form };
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

const GROUP_KINDS = new Set(["group", "bundle", "pack"]);
const MEMBER_LIST_KEYS = ["members", "rows", "items", "entries"] as const;

/** A frame payload is a terminal group packet when it is a tagged record that
 * carries a nonempty member list. A bare JSON array of movements is accepted
 * as the same wire representation. */
export function groupList(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (!GROUP_KINDS.has(String(row.kind))) return null;
  for (const name of MEMBER_LIST_KEYS) {
    const list = row[name];
    if (Array.isArray(list)) return list;
  }
  return null;
}

export function isGroupRecord(data: unknown): boolean {
  return groupList(data) !== null;
}

/** Extract the raw member list of a group record, throwing when the value is
 * not a group packet with a list. */
export function expandGroupMembers(data: unknown): unknown[] {
  const list = groupList(data);
  if (list === null) throw new Error("record is not a grouped packet with a member list");
  return list;
}

/** Accept fixture/encoder shorthands such as `{ group: [...] }` or
 * `{ members: [...] }` without an explicit `kind: "group"` tag. */
export function normalizeEncodeValue(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const row = value as Record<string, unknown>;
  if (GROUP_KINDS.has(String(row.kind))) return row;
  if (Array.isArray(row.group)) return groupRecord(row.group);
  if (Array.isArray(row.members)) return groupRecord(row.members);
  return value;
}

/** Accept both plain movement members and wrapped forms such as
 * `{ seq: 1, action: { kind: "receive", ... } }`. */
function normalizeMember(value: unknown, position: number): Record<string, unknown> {
  const member = record(value, "group member " + (position + 1));
  if (typeof member.kind === "string") return member;
  const wrapped = member.action ?? member.movement ?? member.scan;
  if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
    const inner = wrapped as Record<string, unknown>;
    return { ...inner, seq: member.seq ?? inner.seq };
  }
  return member;
}

export function memberSignature(entry: Entry): MemberSignature {
  const params: Record<string, string> = {};
  switch (entry.kind) {
    case "receive":
      params.wave = entry.wave; params.origin = entry.origin; params.stub = entry.stub;
      break;
    case "load":
      params.run = entry.run;
      break;
    case "unload":
      params.run = entry.run; params.tent = entry.tent;
      break;
    case "claim":
      params.tent = entry.tent; params.stub = entry.stub;
      break;
    case "cancel":
      params.origin = entry.origin;
      break;
  }
  return { seq: entry.seq, at: entry.at, box: entry.box, kind: entry.kind, params };
}

/** Content fingerprint of the ordered member sequence. Same batch number or
 * same file digest is never used as a substitute for this comparison. */
export function contentFingerprint(rows: readonly Entry[]): string {
  return digest(canonical(rows.map(memberSignature)));
}

export function sameMemberContent(a: readonly Entry[], b: readonly Entry[]): boolean {
  return a.length === b.length && contentFingerprint(a) === contentFingerprint(b);
}

/** Position-by-position comparison of two representations of one batch.
 * Differences name the member ordinal and the semantic fields that diverge. */
export function diffMemberLists(base: readonly Entry[], other: readonly Entry[]): MemberDifference[] {
  const differences: MemberDifference[] = [];
  const length = Math.max(base.length, other.length);
  for (let position = 0; position < length; position++) {
    const baseEntry = base[position];
    const otherEntry = other[position];
    if (!baseEntry || !otherEntry) {
      differences.push({
        position, seq: baseEntry?.seq ?? otherEntry?.seq ?? null, fields: ["length"],
        base: baseEntry ? memberSignature(baseEntry) : null,
        other: otherEntry ? memberSignature(otherEntry) : null,
      });
      continue;
    }
    const b = memberSignature(baseEntry);
    const o = memberSignature(otherEntry);
    const fieldsFound: string[] = [];
    if (b.box !== o.box) fieldsFound.push("box");
    if (b.at !== o.at) fieldsFound.push("at");
    if (b.kind !== o.kind) fieldsFound.push("action");
    for (const name of new Set([...Object.keys(b.params), ...Object.keys(o.params)])) {
      if (b.params[name] !== o.params[name]) fieldsFound.push(name);
    }
    if (b.seq !== o.seq) fieldsFound.push("seq");
    if (fieldsFound.length) {
      differences.push({ position, seq: baseEntry.seq, fields: fieldsFound, base: b, other: o });
    }
  }
  return differences;
}

/** Build the canonical tagged group packet value for a list of movements. */
export function groupRecord(members: unknown[]): GroupDescriptor {
  return { kind: "group", members };
}

/** Assign contiguous archive-wide sequence numbers to rows that omit them.
 * Group descriptors keep their envelope and each missing member seq is filled
 * from the same global counter; explicit sequences are preserved and still
 * validated by the archive reader. */
export function prepareEncodeValues(rows: readonly unknown[]): unknown[] {
  let sequence = 0;
  const nextSeq = (explicit: unknown): number => {
    if (typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit >= 1) {
      sequence = explicit;
      return explicit;
    }
    sequence += 1;
    return sequence;
  };
  return rows.map(value => {
    const row = record(value, "fixture row");
    const list = groupList(row);
    if (row.kind === "group" && list) {
      const members = list.map((member, index) => {
        const item = record(member, "group member " + (index + 1));
        if (typeof item.seq !== "number") item.seq = nextSeq(undefined);
        else nextSeq(item.seq);
        return item;
      });
      return { ...row, members };
    }
    if (typeof row.seq !== "number") row.seq = nextSeq(undefined);
    else nextSeq(row.seq);
    return row;
  });
}

export class ArchiveReader {
  private header: Header | null = null;
  /** Logical entries expanded so far. Group members are added together only
   * after their complete checksummed frame has been consumed. */
  readonly rows: Entry[] = [];
  private readonly faults: Archive["faults"] = [];
  private opened = false;
  private sealed = false;
  private count = 0;
  private frameCount = 0;
  private groupFrames = 0;
  private lastTimestamp = 0;
  private size = 0;
  private readonly contents = createHash("sha256");
  private readonly memberContents = createHash("sha256");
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
    const frameRollup = this.contents.digest("hex");
    const memberRollup = this.memberContents.digest("hex");
    try {
      fields(data, ["kind", "count", "rollup"], "seal");
      const declaredCount = whole(data.count, "count", 0, MAX_ROWS);
      // The seal counts logical detail members. Group-aware producers that
      // still count detail frames are accepted only when groups are present.
      const countMatches = declaredCount === this.count ||
        (this.groupFrames > 0 && declaredCount === this.frameCount);
      if (!countMatches) {
        this.fault("count", source);
      }
      if (data.rollup !== frameRollup && data.rollup !== memberRollup) {
        this.fault("rollup", source);
      }
    } catch (error) {
      this.fault("seal", source, error);
    }
  }

  /** Validate and append one logical member. The caller has already advanced
   * the archive-wide member counter; the enclosing complete frame is the
   * evidence span, so partial group bytes never reach this method. */
  private admitMember(member: Record<string, unknown>, source: Origin, form: EncodingForm): void {
    try {
      // Group member lists may rely on list order for the sequence; the
      // archive-wide ordinal is then the member sequence. Plain frames keep
      // the historical requirement that seq is present and contiguous.
      const effective = form === "group" && member.seq === undefined
        ? { ...member, seq: this.count }
        : member;
      const entry = movement(effective, source, form);
      if (entry.seq !== this.count || entry.at < this.lastTimestamp) {
        this.fault("sequence", source);
      }
      this.lastTimestamp = Math.max(entry.at, this.lastTimestamp);
      this.rows.push(entry);
    } catch (error) {
      this.fault("movement", source, error);
    }
  }

  private consumeDetail(rawMembers: unknown[], source: Origin, payload: Buffer, grouped: boolean): void {
    this.frameCount++;
    if (grouped) this.groupFrames++;
    // Frame-level rollup binds the exact transported body; member-level
    // rollup supports terminals that seal concatenated member bodies.
    this.contents.update(payload);
    rawMembers.forEach((raw, index) => {
      this.count++;
      if (this.count > MAX_ROWS) {
        throw new Error("archive exceeds event limit");
      }
      let member: Record<string, unknown>;
      try {
        member = normalizeMember(raw, index);
      } catch (error) {
        this.fault("schema", source, error);
        return;
      }
      // Compact re-serialization of the parsed member reproduces the embedded
      // member body text for terminals that seal concatenated member bodies.
      this.memberContents.update(JSON.stringify(member));
      this.admitMember(member, source, grouped ? "group" : "frames");
    });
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
    // A bare JSON array is the member-list form of a group packet.
    if (Array.isArray(event.data)) {
      if (first) {
        this.fault("open", source, new Error("archive must start with open record version 1"));
        return;
      }
      this.consumeDetail(event.data as unknown[], source, event.payload, true);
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
    const groupListValue = groupList(row);
    if (groupListValue !== null) {
      this.consumeDetail(groupListValue, source, event.payload, true);
      return;
    }
    this.consumeDetail([row], source, event.payload, false);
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
      rows: this.rows, faults: this.faults, complete: this.faults.length === 0,
      form: this.groupFrames > 0 ? "group" : "frames", frames: this.frameCount, members: this.count };
    return this.result;
  }
}

export function encodeArchive(header: Header, values: unknown[]): Buffer {
  const prepared = prepareEncodeValues(values.map(normalizeEncodeValue));
  if (prepared.length > MAX_ROWS) {
    throw new Error("archive exceeds event limit");
  }
  const contents = createHash("sha256");
  const items = [packet({ kind: "open", version: 1, ...header })];
  let bytes = items[0].length;
  let memberCount = 0;
  for (const value of prepared) {
    const actual = packet(value);
    bytes += actual.length;
    if (bytes > MAX_FILE) {
      throw new Error("archive exceeds byte limit");
    }
    const len = actual.readUInt32BE(4);
    contents.update(actual.subarray(8, 8 + len));
    items.push(actual);
    const list = groupList(value);
    memberCount += list ? list.length : 1;
  }
  items.push(packet({ kind: "seal", count: memberCount, rollup: contents.digest("hex") }));
  const data = Buffer.concat(items);
  const reader = new ArchiveReader("encoded");
  reader.push(data);
  const checked = reader.finish();
  if (!checked.complete) {
    throw new Error("invalid supplied archive: " + checked.faults[0].code + " " + (checked.faults[0].information ?? ""));
  }
  return data;
}

/** Framed BD01 packet carrying one terminal group record with its member
 * list. The packet itself is complete and checksummed; it is meant to sit
 * between the open and seal frames of an archive. */
export function groupPacket(members: unknown[]): Buffer {
  return packet(groupRecord(members));
}

/** Encode an archive whose detail stream is a single new-terminal group
 * packet holding every member action. */
export function encodeGroupArchive(header: Header, members: unknown[]): Buffer {
  return encodeArchive(header, [groupRecord(members)]);
}

/** Encode an archive from several group packets, each with its own member
 * list. Sequence numbers stay contiguous across all members. */
export function encodeGroupedArchive(header: Header, groups: unknown[][]): Buffer {
  return encodeArchive(header, groups.map(members => groupRecord(members)));
}

/** Common alternative names used by downstream tooling. */
export const encodeGroupTape = encodeGroupArchive;
export const encodeGroupBundle = encodeGroupedArchive;
export const encodeGroup = encodeGroupArchive;
export const encodeGroups = encodeGroupedArchive;

/** Encode one group frame. Accepts either a member list or a complete group
 * record value. */
export function encodeGroupPacket(value: unknown): Buffer {
  if (Array.isArray(value)) return groupPacket(value);
  if (value && typeof value === "object" && Array.isArray((value as Record<string, unknown>).members)) {
    return packet(value);
  }
  return groupPacket([value]);
}

/** Reader entry point alias for archives that contain grouped packets. */
export const readGroupArchive = readArchive;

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
