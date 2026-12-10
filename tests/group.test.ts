import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ArchiveReader, diffMemberLists, sameMemberContent } from "../src/intake/archive.js";
import { digest, packet } from "../src/intake/wire.js";
import { original, report } from "../src/reports/snapshot.js";
import { base, bytes, groupBytes, load, parse, policy, receive, shifts, twinShift, type Movement } from "./data.js";

const intakeMoves = () => [receive("Blue", 5), receive("Yellow", 6), receive("Quiet", 7, "StubQuiet", true)];

test("group packet expands its member list once and keeps the complete frame as evidence", () => {
  const tape = groupBytes("Intake", intakeMoves());
  const full = parse("Group", tape, [65536]);
  assert.equal(full.complete, true, JSON.stringify(full.faults));
  assert.equal(full.form, "group");
  assert.equal(full.frames, 1);
  assert.equal(full.members, 3);
  assert.deepEqual(full.rows.map(row => [row.seq, row.box, row.at, row.kind, row.form]), [
    [1, "Blue", 5, "receive", "group"],
    [2, "Yellow", 6, "receive", "group"],
    [3, "Quiet", 7, "receive", "group"],
  ]);
  const span = full.rows[0]!.evidence;
  assert.ok(full.rows.every(row => row.evidence.lower === span.lower && row.evidence.upper === span.upper));
  const frame = tape.subarray(span.lower, span.upper);
  assert.equal(frame.subarray(0, 4).toString("ascii"), "BD01");
  assert.equal(frame.subarray(-2).toString("ascii"), "\r\n");
  assert.equal(frame.length, span.upper - span.lower);

  for (let width = 1; width <= 40; width++) {
    const cut = parse("Group", tape, [width, width + 1, 3, 7]);
    assert.equal(cut.complete, true, `width ${width}: ${JSON.stringify(cut.faults)}`);
    assert.deepEqual(cut.rows.map(row => row.box), ["Blue", "Yellow", "Quiet"]);
  }
  assert.deepEqual(parse("Group", tape, [1]).rows.map(row => row.evidence), full.rows.map(row => row.evidence));
});

test("half a member's bytes never count an early handover; the list appears atomically", () => {
  const tape = groupBytes("Intake", [receive("Blue", 5), receive("Yellow", 6)]);
  const complete = parse("G", tape);
  const span = complete.rows[0]!.evidence;
  const midFrame = span.lower + Math.floor((span.upper - span.lower) / 2);
  const half = parse("G", tape.subarray(0, midFrame), [1]);
  assert.equal(half.rows.length, 0);
  assert.deepEqual(half.faults.map(fault => fault.code), ["incomplete", "missing_seal"]);

  const reader = new ArchiveReader("G");
  const observedCounts: number[] = [];
  for (let i = 0; i < tape.length; i++) {
    reader.push(tape.subarray(i, i + 1));
    observedCounts.push(reader.rows.length);
  }
  reader.finish();
  assert.equal(reader.rows.length, 2);
  // No intermediate 1-member state: both members appear when the complete
  // checksummed group frame is consumed.
  assert.deepEqual([...new Set(observedCounts.filter(count => count > 0))], [2]);
});

test("frame and group representations of one team/batch reconcile to a single handover", async () => {
  const baseline = report(policy, base());
  const twin = twinShift();
  const view = report(policy, [twin.old, twin.group, twin.lorry, twin.desk]);
  assert.equal(view.result.ready, true);
  assert.deepEqual(view.result.active.map(box => [box.id, box.location.kind]),
    baseline.result.active.map(box => [box.id, box.location.kind]));
  assert.equal(view.result.decisions.length, baseline.result.decisions.length);
  assert.deepEqual(view.result.disputes, []);

  const summaries = new Map(view.result.inputs.map(row => [row.input, row]));
  assert.equal(summaries.get("Gate")!.state, "accepted");
  assert.equal(summaries.get("GroupGate")!.state, "duplicate");
  assert.deepEqual(summaries.get("GroupGate")!.equivalent, ["Gate"]);
  assert.equal(summaries.get("GroupGate")!.form, "group");

  const blueReceive = view.result.decisions.find(d => d.box === "Blue" && d.kind === "receive")!;
  assert.equal(blueReceive.evidence.input, "Gate");
  assert.equal(blueReceive.form, "frames");
  assert.equal(blueReceive.alternatives.length, 1);
  const alt = blueReceive.alternatives[0]!;
  assert.equal(alt.input, "GroupGate");
  assert.equal(alt.form, "group");

  const root = await mkdtemp(join(tmpdir(), "relay-group-evidence-"));
  try {
    const oldPath = join(root, "Gate.bin");
    const groupPath = join(root, "GroupGate.bin");
    const oldTape = shifts()[0]!.bytes;
    await writeFile(oldPath, oldTape);
    await writeFile(groupPath, twin.groupTape);
    const oldBytes = await original(blueReceive.evidence, [{ input: "Gate", path: oldPath }]);
    assert.equal(oldBytes.toString("hex"), oldTape.subarray(blueReceive.evidence.lower, blueReceive.evidence.upper).toString("hex"));
    const groupBytesBack = await original(alt.evidence, [{ input: "GroupGate", path: groupPath }]);
    assert.equal(groupBytesBack.subarray(0, 4).toString("ascii"), "BD01");
    assert.equal(groupBytesBack.subarray(-2).toString("ascii"), "\r\n");
    assert.equal(groupBytesBack.toString("hex"),
      twin.groupTape.subarray(alt.evidence.lower, alt.evidence.upper).toString("hex"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // Label ordering must not change the reconciliation: the group source can
  // be the adopted original while the frame tape remains alternate evidence.
  const oldTape = shifts()[0]!.bytes;
  const groupTape = groupBytes("Intake", intakeMoves());
  const reversed = report(policy, [
    parse("AaaGroup", groupTape, [1]), parse("Gate", oldTape), base()[1]!, base()[2]!,
  ]);
  assert.equal(reversed.result.ready, true);
  const reversedReceive = reversed.result.decisions.find(d => d.box === "Blue" && d.kind === "receive")!;
  assert.equal(reversedReceive.evidence.input, "AaaGroup");
  assert.equal(reversedReceive.form, "group");
  assert.deepEqual(reversedReceive.alternatives.map(a => [a.input, a.form]), [["Gate", "frames"]]);
  assert.deepEqual(reversed.result.inputs.filter(i => i.team === "Intake").map(i => [i.input, i.state]),
    [["AaaGroup", "accepted"], ["Gate", "duplicate"]]);
});

test("member box/time/action contradictions name the divergent source and block the manifest", () => {
  const oldTape = bytes("Intake", intakeMoves());
  const badGroup = groupBytes("Intake", [
    receive("Cyan", 5), receive("Yellow", 6), receive("Quiet", 7, "StubQuiet", true),
  ]);
  const view = report(policy, [parse("Old", oldTape), parse("New", badGroup, [1]), base()[1]!, base()[2]!]);
  assert.equal(view.result.ready, false);
  assert.deepEqual(view.result.inputs.filter(i => i.team === "Intake").map(i => i.state),
    ["conflicted", "conflicted"]);
  assert.equal(view.result.disputes.length, 1);
  const dispute = view.result.disputes[0]!;
  assert.equal(dispute.team, "Intake");
  assert.equal(dispute.batch, "BatchOne");
  assert.deepEqual([...dispute.sources].sort(), ["New", "Old"]);
  const first = dispute.members.find(member => member.position === 0)!;
  assert.ok(first.fields.includes("box"));
  const boxes = Object.fromEntries(first.reports.map(reportRow => [reportRow.input, reportRow.box]));
  assert.deepEqual(boxes, { New: "Cyan", Old: "Blue" });
  assert.ok(first.divergent.length > 0);
  assert.match(first.message, /New/);
  assert.match(first.message, /Old/);
  assert.equal(view.result.active.length, 0);

  // A shared batch label is never proof of identical content: wholly
  // different members still produce a dispute rather than a duplicate.
  const otherTape = bytes("Intake", [receive("Red", 5)], "BatchOne");
  const legacy = report(policy, [parse("Conflict", otherTape), parse("Gate", oldTape)]);
  assert.equal(legacy.result.ready, false);
  assert.ok(legacy.result.disputes.length >= 1);
  assert.deepEqual(legacy.result.inputs.filter(i => i.team === "Intake").map(i => i.state),
    ["conflicted", "conflicted"]);
});

test("content signatures compare semantics across wrapping and detect action detail changes", () => {
  const frame = parse("A", bytes("Intake", [receive("Blue", 5)]));
  const group = parse("B", groupBytes("Intake", [receive("Blue", 5)]));
  assert.equal(sameMemberContent(frame.rows, group.rows), true);
  const laterTime = parse("C", groupBytes("Intake", [receive("Blue", 6)]));
  assert.equal(sameMemberContent(frame.rows, laterTime.rows), false);
  const otherStub = parse("D", groupBytes("Intake", [receive("Blue", 5, "StubOther")] as Movement[]));
  assert.deepEqual(diffMemberLists(frame.rows, otherStub.rows)[0]!.fields, ["stub"]);
  const otherAction = parse("E", groupBytes("Intake", [load("Blue", 5)]));
  assert.deepEqual(diffMemberLists(frame.rows, otherAction.rows)[0]!.fields,
    ["action", "wave", "origin", "stub", "run"]);
});

test("group members without explicit seq inherit the archive-wide ordinal", () => {
  const header = { shift: "RelayDay", team: "Intake", batch: "SeqLess" };
  const open = packet({ kind: "open", version: 1, ...header });
  const members = [
    { kind: "receive", box: "Blue", at: 5, wave: "WaveEarly", origin: "GateOne", stub: "StubBlue" },
    { kind: "receive", box: "Yellow", at: 6, wave: "WaveEarly", origin: "GateOne", stub: "StubYellow" },
  ];
  const group = packet({ kind: "group", members });
  const rollup = digest(group.subarray(8, 8 + group.readUInt32BE(4)));
  const seal = packet({ kind: "seal", count: 2, rollup });
  const tape = Buffer.concat([open, group, seal]);
  const read = parse("SeqLess", tape, [1]);
  assert.equal(read.complete, true, JSON.stringify(read.faults));
  assert.deepEqual(read.rows.map(row => [row.seq, row.box]), [[1, "Blue"], [2, "Yellow"]]);
});

test("a malformed group member is recorded as a fault without aborting the stream", () => {
  const header = { shift: "RelayDay", team: "Intake", batch: "BadMember" };
  const open = packet({ kind: "open", version: 1, ...header });
  const group = packet({ kind: "group", members: [
    { kind: "receive", box: "Blue", at: 5, seq: 1, wave: "WaveEarly", origin: "GateOne", stub: "StubBlue" },
    "not-an-object",
  ] });
  const rollup = digest(group.subarray(8, 8 + group.readUInt32BE(4)));
  const seal = packet({ kind: "seal", count: 2, rollup });
  const tape = Buffer.concat([open, group, seal]);
  const read = parse("BadMember", tape, [1, 5, 13]);
  assert.equal(read.complete, false);
  assert.ok(read.faults.some(fault => fault.code === "schema"));
  assert.equal(read.rows.length, 1);
  assert.equal(read.rows[0]!.box, "Blue");
});

test("cli encodes group fixtures and the desk reads back both evidences", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relay-group-cli-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
      const call = (code: number, ...args: string[]) => {
        const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15_000 });
        assert.ifError(result.error);
        assert.equal(result.status, code, result.stderr || result.stdout);
        return JSON.parse(code === 2 ? result.stderr : result.stdout);
      };
      const writeJson = async (name: string, data: unknown) => {
        const path = join(dir, name);
        await writeFile(path, JSON.stringify(data));
        return path;
      };
      const policyPath = await writeJson("policy.json", policy);
      const oldFixture = await writeJson("old.json", {
        shift: "RelayDay", team: "Intake", batch: "BatchOne", rows: [
          { kind: "receive", box: "Blue", at: 5, seq: 1, wave: "WaveEarly", origin: "GateOne", stub: "StubBlue" },
          { kind: "receive", box: "Yellow", at: 6, seq: 2, wave: "WaveEarly", origin: "GateOne", stub: "StubYellow" },
        ],
      });
      const groupFixture = await writeJson("group.json", {
        shift: "RelayDay", team: "Intake", batch: "BatchOne", rows: [
          { kind: "group", members: [
            { kind: "receive", box: "Blue", at: 5, seq: 1, wave: "WaveEarly", origin: "GateOne", stub: "StubBlue" },
            { kind: "receive", box: "Yellow", at: 6, seq: 2, wave: "WaveEarly", origin: "GateOne", stub: "StubYellow" },
          ] },
        ],
      });
      const lorryFixture = await writeJson("lorry.json", {
        shift: "RelayDay", team: "Transit", batch: "BatchOne", rows: [
          { kind: "load", box: "Blue", at: 17, seq: 1, run: "RouteEast" },
          { kind: "unload", box: "Blue", at: 31, seq: 2, run: "RouteEast", tent: "TentEast" },
        ],
      });
      const deskFixture = await writeJson("desk.json", {
        shift: "RelayDay", team: "Counter", batch: "BatchOne", rows: [
          { kind: "claim", box: "Blue", at: 50, seq: 1, tent: "TentEast", stub: "StubBlue" },
        ],
      });
      const oldBin = join(dir, "Old.bin");
      const newBin = join(dir, "New.bin");
      const lorryBin = join(dir, "Lorry.bin");
      const deskBin = join(dir, "Desk.bin");
      call(0, "encode", "--fixture", oldFixture, "--out", oldBin);
      call(0, "encode", "--fixture", groupFixture, "--out", newBin);
      call(0, "encode", "--fixture", lorryFixture, "--out", lorryBin);
      call(0, "encode", "--fixture", deskFixture, "--out", deskBin);
      const args = ["--policy", policyPath, "--archive", `Old=${oldBin}`, "--archive", `New=${newBin}`,
        "--archive", `Lorry=${lorryBin}`, "--archive", `Desk=${deskBin}`];
      const view = call(0, "replay", ...args, "--width", "1");
      assert.equal(view.result.ready, true);
      assert.deepEqual(view.result.inputs.map((row: { input: string; state: string }) => [row.input, row.state]),
        [["Desk", "accepted"], ["Lorry", "accepted"], ["New", "accepted"], ["Old", "duplicate"]]);

      const proof = join(dir, "signed.json");
      const issued = call(0, "issue", ...args, "--width", "7", "--out", proof);
      assert.equal(issued.count, 2);
      assert.deepEqual(call(0, "verify", ...args, "--width", "7", "--signed", proof), { valid: true, differences: [] });

      const evidence = call(0, "evidence", ...args, "--width", "7", "--box", "Blue");
      const receives = evidence.entries.filter((entry: { event: { kind: string } }) => entry.event.kind === "receive");
      assert.equal(receives.length, 2);
      assert.ok(receives.every((entry: { raw: string }) => entry.raw.startsWith("42443031") && entry.raw.endsWith("0d0a")));
      assert.deepEqual(receives.map((entry: { role: string; source: string; form: string }) =>
        [entry.role, entry.source, entry.form]).sort(),
        [["adopted", "New", "group"], ["alternate", "Old", "frames"]]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
});
