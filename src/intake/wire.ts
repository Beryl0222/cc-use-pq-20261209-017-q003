import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const MAX_PAYLOAD = 65_536;
export const MAX_FILE = 48 * 1024 * 1024;
const PREFIX = 8;
const HASH = 32;
const CR = 13;
const LF = 10;
const MARKER = Buffer.from("BD01");
const endBytes = Buffer.from("\r\n");

export function digest(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface Span {
  lower: number;
  upper: number;
  digest: string;
}
export type Packet =
  | { kind: "record"; data: unknown; span: Span; payload: Buffer }
  | { kind: "fault"; span: Span; code: string };

interface Pending {
  offset: number;
  pointer: number;
  prefix: Buffer;
  payload: Buffer | null;
  tail: Buffer;
  hash: ReturnType<typeof createHash>;
}

function fresh(offset: number): Pending {
  return {
    offset,
    pointer: 0,
    prefix: Buffer.alloc(PREFIX),
    payload: null,
    tail: Buffer.alloc(HASH + 2),
    hash: createHash("sha256"),
  };
}

/** Every complete packet carries its original half-open range. A bad length
 * stops framing after its prefix since no later boundary can be trusted. */
export class PacketReader {
  private readonly emit: (event: Packet) => void;
  private packet = fresh(0);
  private offset = 0;
  private fatal = false;
  private ended = false;

  constructor(emit: (event: Packet) => void) {
    this.emit = emit;
  }

  private error(code: string): void {
    this.emit({ kind: "fault", code, span: this.span() });
    this.packet = fresh(this.offset);
  }

  private span(): Span {
    return { lower: this.packet.offset, upper: this.offset, digest: this.packet.hash.digest("hex") };
  }

  private checkHeader(): void {
    const hasMarker = this.packet.prefix.subarray(0, 4).equals(MARKER);
    const size = this.packet.prefix.readUInt32BE(4);
    if (!hasMarker || size === 0 || size > MAX_PAYLOAD) {
      this.error(hasMarker ? "length" : "marker");
      this.fatal = true;
      return;
    }
    this.packet.payload = Buffer.allocUnsafe(size);
  }

  private complete(): void {
    const { payload, tail } = this.packet;
    if (tail[HASH] !== CR || tail[HASH + 1] !== LF) {
      this.error("terminator");
      return;
    }
    if (digest(payload!) !== tail.subarray(0, HASH).toString("hex")) {
      this.error("checksum");
      return;
    }
    let text: string;
    try {
      text = utf8.decode(payload!);
    } catch {
      this.error("encoding");
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.error("json");
      return;
    }
    this.emit({ kind: "record", data: value, span: this.span(), payload: payload! });
    this.packet = fresh(this.offset);
  }

  push(buff: Buffer): void {
    if (this.ended) {
      throw new Error("cannot append to an ended stream");
    }
    if (this.offset + buff.length > MAX_FILE) {
      throw new Error("archive exceeds byte limit");
    }
    for (let cursor = 0; cursor < buff.length;) {
      if (this.fatal) {
        this.offset += buff.length - cursor;
        return;
      }
      const p = this.packet;
      let target: Buffer;
      let position: number;
      let action = 0;
      if (p.pointer < PREFIX) {
        target = p.prefix;
        position = p.pointer;
        action = 1;
      } else if (p.pointer < PREFIX + p.payload!.length) {
        target = p.payload!;
        position = p.pointer - PREFIX;
      } else {
        target = p.tail;
        position = p.pointer - PREFIX - p.payload!.length;
        action = 2;
      }
      const take = Math.min(target.length - position, buff.length - cursor);
      const portion = buff.subarray(cursor, cursor + take);
      portion.copy(target, position);
      p.hash.update(portion);
      cursor += take;
      p.pointer += take;
      this.offset += take;
      if (position + take !== target.length) {
        continue;
      }
      if (action === 1) {
        this.checkHeader();
      } else if (action === 2) {
        this.complete();
      }
    }
  }

  finish(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    if (this.packet.pointer) {
      this.error("incomplete");
    }
  }
}

export function packet(value: unknown): Buffer {
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new Error("cannot encode empty record");
  }
  const payload = Buffer.from(text, "utf8");
  if (payload.length > MAX_PAYLOAD) {
    throw new Error("record exceeds length limit");
  }
  const header = Buffer.alloc(PREFIX);
  MARKER.copy(header);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload, Buffer.from(digest(payload), "hex"), endBytes]);
}
