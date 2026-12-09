import { byKey } from "../custody/policy.js";
import type { Decision, Item, Replay } from "../custody/replay.js";
import type { Origin } from "../intake/archive.js";
import { canonical, type Report } from "./snapshot.js";

interface Position {
  at: number;
  location: Item["location"];
  evidence: Origin;
}
interface Changes {
  box: string;
  from: Position | null;
  to: Position | null;
  reason: "new_item" | "source_lost" | "moved" | "evidence_changed";
  addedDecisions: Decision[];
}
function positions(replay: Replay): Map<string, Position> {
  return new Map(replay.active.map(box => [box.id, { location: box.location, evidence: box.latest, at: box.at }]));
}
function marker(row: Decision): string {
  const ref = row.evidence;
  return JSON.stringify([row.box, row.team, row.kind, row.at, ref.input, ref.digest, ref.lower, ref.upper]);
}

export function difference(before: Report, after: Report): {
  shift: string;
  beforeReady: boolean;
  afterReady: boolean;
  moved: Changes[];
  remainingDelta: number;
  closedDelta: number;
  changedReports: string[];
} {
  if (canonical(before.policy) !== canonical(after.policy)) {
    throw new Error("only matching shift policies may be compared");
  }
  const prior = positions(before.result);
  const updated = positions(after.result);
  const priorDecisions = new Set(before.result.decisions.map(marker));
  const changes = new Map<string, Decision[]>();
  for (const d of after.result.decisions) {
    if (!priorDecisions.has(marker(d))) {
      const rows = changes.get(d.box) ?? [];
      rows.push(d);
      changes.set(d.box, rows);
    }
  }
  const moved: Changes[] = [];
  for (const box of [...new Set([...prior.keys(), ...updated.keys()])].sort(byKey)) {
    const from = prior.get(box) ?? null;
    const to = updated.get(box) ?? null;
    if (canonical(from) === canonical(to)) continue;
    const reason = !from ? "new_item" : !to ? "source_lost"
      : canonical(from.location) !== canonical(to.location) ? "moved" : "evidence_changed";
    moved.push({ box, from, to, reason, addedDecisions: changes.get(box) ?? [] });
  }
  const oldFiles = new Map(before.result.inputs.map(row => [row.input, row]));
  const newFiles = new Map(after.result.inputs.map(row => [row.input, row]));
  const changedReports = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort(byKey).filter(name =>
    canonical(oldFiles.get(name) ?? null) !== canonical(newFiles.get(name) ?? null));
  return { shift: after.policy.label, beforeReady: before.result.ready, afterReady: after.result.ready,
    moved, remainingDelta: after.inventory.remaining - before.inventory.remaining,
    closedDelta: after.inventory.closed - before.inventory.closed, changedReports };
}
