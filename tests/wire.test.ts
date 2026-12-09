import assert from "node:assert/strict";
import test from "node:test";
import { ArchiveReader, encodeArchive } from "../src/intake/archive.js";
import { digest, MAX_PAYLOAD, packet, PacketReader, type Packet } from "../src/intake/wire.js";
import { bytes, parse, receive } from "./data.js";

function read(data: Buffer, widths: number[]): Packet[] {
  const results: Packet[] = [];
  const stream = new PacketReader(item => results.push(item));
  for (let i = 0, a = 0; a < data.length; i++) {
    const next = a + widths[i % widths.length];
    stream.push(data.subarray(a, next));
    a = next;
  }
  stream.finish();
  stream.finish();
  return results;
}

function damagedPayload(raw: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write("BD01", 0);
  header.writeUInt32BE(raw.length, 4);
  return Buffer.concat([header, raw, Buffer.from(digest(raw), "hex"), Buffer.from("\r\n")]);
}

test("all single cut positions preserve packet content and evidence", () => {
  const a = packet({ kind: "open", label: "多语ð§³", mixed: "\r\n" });
  const b = packet({ id: 7, note: "BD01在正文不是包头" });
  const data = Buffer.concat([a, b]);
  const reference = read(data, [4096]);
  for (let i = 1; i < data.length; i++) {
    assert.deepEqual(read(data, [i, data.length]), reference);
  }
  assert.deepEqual(read(data, [1]), reference);
  assert.deepEqual(reference.map(item => item.span), [
    { lower: 0, upper: a.length, digest: digest(a) },
    { lower: a.length, upper: data.length, digest: digest(b) },
  ]);
  assert.equal(reference[0].kind, "record");
  if (reference[0].kind === "record") {
    assert.deepEqual(reference[0].data, { kind: "open", label: "多语ð§³", mixed: "\r\n" });
  }
});

test("checksum and terminator problems preserve own range and do not consume the next record", () => {
  const a = packet({ bad: "hash" });
  const b = packet({ bad: "terminator" });
  a[10] ^= 2;
  b[b.length - 1] = 1;
  const c = packet({ okay: true });
  const stream = Buffer.concat([a, b, c]);
  const actual = read(stream, [1, 50, 3]);
  assert.deepEqual(actual.map(item => item.kind === "fault" ? item.code : "read"), [
    "checksum", "terminator", "read",
  ]);
  assert.equal(actual[0].span.digest, digest(a));
  assert.equal(actual[1].span.digest, digest(b));
  assert.equal(actual[2].span.lower, a.length + b.length);
});

test("invalid length cannot be resynchronized by a marker in arbitrary following bytes", () => {
  const prefix = Buffer.from("BD01ffff");
  const c = packet({ later: true });
  const stream = Buffer.concat([prefix, c]);
  const view = read(stream, [2, 4096]);
  assert.deepEqual(view, [{ kind: "fault", code: "length", span: { lower: 0, upper: 8, digest: digest(prefix) } }]);
  assert.deepEqual(read(stream, [1]), view);
  const marker = Buffer.from(prefix);
  marker.write("NOPE");
  const result = read(Buffer.concat([marker, c]), [1]);
  assert.equal(result[0].kind === "fault" && result[0].code, "marker");
});

test("invalid encoding differs from malformed JSON after legitimate checksum", () => {
  const encoding = damagedPayload(Buffer.from([0x22, 0xf0, 0x28, 0x22]));
  const syntax = damagedPayload(Buffer.from('{"label":'));
  const data = Buffer.concat([encoding, syntax, packet(17)]);
  const entries = read(data, [1, 3, 8]);
  assert.deepEqual(entries.map(item => item.kind === "fault" ? item.code : item.data), ["encoding", "json", 17]);
});

test("partial packets report exactly observed bytes at header, body and delimiter", () => {
  const one = packet({ complete: true });
  assert.deepEqual(read(Buffer.alloc(0), [1]), []);
  for (const stop of [1, 7, 11, one.length - 1]) {
    const before = one.subarray(0, stop);
    const result = read(before, [1]);
    assert.deepEqual(result, [{ kind: "fault", code: "incomplete",
      span: { lower: 0, upper: stop, digest: digest(before) } }]);
  }
  const seen: Packet[] = [];
  const empty = new PacketReader(item => seen.push(item));
  empty.finish();
  assert.throws(() => empty.push(one), /ended/);
  assert.equal(seen.length, 0);
});

test("payload length limit holds for exactly sized packets and non-encodable inputs", () => {
  const ok = packet("a".repeat(MAX_PAYLOAD - 2));
  const wrapped = read(ok, [32767, 3]);
  assert.equal(wrapped[0].kind, "record");
  assert.throws(() => packet("a".repeat(MAX_PAYLOAD - 1)), /length limit/);
  assert.throws(() => packet(undefined), /empty record/);
});

test("archive seals complete rows, preserving output across widths and repeated finish", () => {
  const tape = bytes("Intake", [receive("Blue", 6), receive("Purple", 8)]);
  const value = parse("Gate", tape, [1]);
  assert.deepEqual(value, parse("Gate", tape, [43, 7, 399]));
  assert.equal(value.complete, true);
  assert.equal(value.size, tape.length);
  assert.equal(value.digest, digest(tape));
  assert.equal(value.rows[0].kind, "receive");
  assert.deepEqual(value.rows.map(row => row.seq), [1, 2]);
  const reader = new ArchiveReader("Gate");
  reader.push(tape);
  const once = reader.finish();
  assert.strictEqual(reader.finish(), once);
  assert.throws(() => reader.push(tape), /finalized/);
});

test("altering a valid record without resealing fails the archive rollup", () => {
  const tape = bytes("Intake", [receive("Blue", 6)]);
  const pieces = read(tape, [33]);
  const header = tape.subarray(0, pieces[0].span.upper);
  const footer = tape.subarray(pieces[2].span.lower);
  const other = packet({ ...receive("Cyan", 6), seq: 1 });
  const modified = Buffer.concat([header, other, footer]);
  const wrong = parse("Gate", modified, [1]);
  assert.equal(wrong.rows[0].box, "Cyan");
  assert.equal(wrong.complete, false);
  assert.deepEqual(wrong.faults.map(fault => fault.code), ["rollup"]);
});

test("closed archives reject appended records and incomplete seals bind a single missing boundary", () => {
  const tape = bytes("Intake", [receive("Blue", 6)]);
  const tail = Buffer.concat([tape, packet({ ...receive("Purple", 8), seq: 2 })]);
  const extra = parse("Gate", tail);
  assert.equal(extra.rows.length, 1);
  assert.equal(extra.complete, false);
  assert.equal(extra.faults[0].code, "after_seal");
  const partial = parse("Gate", tape.subarray(0, -1), [1]);
  assert.deepEqual(partial.faults.map(fault => fault.code), ["incomplete", "missing_seal"]);
  assert.equal(partial.rows.length, 1);
});

test("encoder requires monotonic times, valid movement and contiguous sequence", () => {
  const header = { shift: "RelayDay", batch: "A", team: "Intake" };
  assert.throws(() => encodeArchive(header, [{ ...receive("X", 10), seq: 4 }]), /sequence/);
  assert.throws(() => encodeArchive(header, [{ ...receive("X", 10), seq: 1 }, { ...receive("Y", 9), seq: 2 }]), /sequence/);
  assert.throws(() => encodeArchive(header, [{ ...receive("X", 10), seq: 1, extra: "unexpected" }]), /movement/);
  assert.equal(parse("empty", encodeArchive(header, [])).complete, true);
});
