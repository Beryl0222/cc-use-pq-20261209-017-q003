import { ArchiveReader, encodeArchive, encodeGroupArchive, type Header, type Move } from "../src/intake/archive.js";

const window = (first: number, until: number) => ({ first, until });
export const policy = {
  label: "RelayDay",
  origin: [{ id: "GateOne", capacity: 5 }, { id: "GateTwo", capacity: 3 }],
  vans: [{ id: "VanA", capacity: 2 }, { id: "VanB", capacity: 3 }],
  tents: [{ id: "TentEast", capacity: 3 }, { id: "TentWest", capacity: 4 }],
  waves: [
    { id: "WaveEarly", origin: "GateOne", checkIn: window(0, 20), pickup: window(40, 85) },
    { id: "WaveLate", origin: "GateTwo", checkIn: window(2, 25), pickup: window(48, 100) },
  ],
  runs: [
    { id: "RouteEast", van: "VanA", tent: "TentEast", waves: ["WaveEarly"], loading: window(15, 27), dropoff: window(30, 40) },
    { id: "RouteWest", van: "VanB", tent: "TentWest", waves: ["WaveLate"], loading: window(18, 30), dropoff: window(35, 45) },
  ],
  requiredTeams: ["Intake", "Transit", "Counter"],
};

export type Movement = Move & { at: number };
export const receive = (box: string, at: number, stub = "Stub" + box, late = false): Movement =>
  ({ kind: "receive", box, at, wave: late ? "WaveLate" : "WaveEarly", origin: late ? "GateTwo" : "GateOne", stub });
export const load = (box: string, at: number, run = "RouteEast"): Movement => ({ kind: "load", box, at, run });
export const unload = (box: string, at: number, run = "RouteEast", tent = "TentEast"): Movement =>
  ({ kind: "unload", box, at, run, tent });
export const claim = (box: string, at: number, stub = "Stub" + box, tent = "TentEast"): Movement =>
  ({ kind: "claim", box, at, tent, stub });
export const cancel = (box: string, at: number, origin = "GateOne"): Movement => ({ kind: "cancel", box, at, origin });

export function bytes(team: string, moves: Movement[], batch = "BatchOne", shift = "RelayDay"): Buffer {
  const header: Header = { shift, team, batch };
  return encodeArchive(header, moves.map((row, i) => ({ ...row, seq: i + 1 })));
}

/** New-terminal representation: every move is a member of one group packet
 * carrying the member list. Sequence numbers stay archive-wide contiguous. */
export function groupBytes(team: string, moves: Movement[], batch = "BatchOne", shift = "RelayDay"): Buffer {
  const header: Header = { shift, team, batch };
  return encodeGroupArchive(header, moves.map((row, i) => ({ ...row, seq: i + 1 })));
}

/** Name aliases for the same grouped tape builder. */
export const groupedBytes = groupBytes;
export const groupTape = groupBytes;

/** The standard three-team shift with the Intake batch additionally supplied
 * in the new grouped representation under a distinct label. */
export function twinShift(groupLabel = "GroupGate", widths = [65536]) {
  const rows = shifts();
  const intakeMoves = [receive("Blue", 5), receive("Yellow", 6), receive("Quiet", 7, "StubQuiet", true)];
  const groupTape = groupBytes("Intake", intakeMoves);
  return {
    old: parse(rows[0]!.input, rows[0]!.bytes, widths),
    group: parse(groupLabel, groupTape, widths),
    lorry: parse(rows[1]!.input, rows[1]!.bytes, widths),
    desk: parse(rows[2]!.input, rows[2]!.bytes, widths),
    groupTape,
  };
}
export function parse(label: string, tape: Buffer, widths = [65536]) {
  const reader = new ArchiveReader(label);
  for (let offset = 0, cursor = 0; offset < tape.length; cursor++) {
    const next = offset + widths[cursor % widths.length];
    reader.push(tape.subarray(offset, next));
    offset = next;
  }
  return reader.finish();
}

export function shifts(counter = [claim("Blue", 50)]) {
  return [
    { input: "Gate", bytes: bytes("Intake", [receive("Blue", 5), receive("Yellow", 6), receive("Quiet", 7, "StubQuiet", true)]) },
    { input: "Lorry", bytes: bytes("Transit", [load("Blue", 17), load("Yellow", 18), load("Quiet", 20, "RouteWest"),
      unload("Blue", 31), unload("Quiet", 37, "RouteWest", "TentWest")]) },
    { input: "Desk", bytes: bytes("Counter", counter) },
  ];
}
export function base(width = 65536) {
  return shifts().map(row => parse(row.input, row.bytes, [width]));
}
