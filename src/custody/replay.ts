import type { Archive, Entry, EvidenceAlternative, Header, MemberSignature, Origin, EncodingForm } from "../intake/archive.js";
import { contentFingerprint, diffMemberLists, memberSignature } from "../intake/archive.js";
import { byKey, includesTime, type MoveKind, type Policy, type Run, type Wave } from "./policy.js";

type Location =
  | { kind: "origin"; id: string }
  | { kind: "van"; id: string; run: string }
  | { kind: "tent"; id: string; run: string }
  | { kind: "claimed"; id: string }
  | { kind: "cancelled"; id: string };

export interface Item {
  id: string;
  wave: string;
  stub: string;
  first: Origin;
  at: number;
  location: Location;
  latest: Origin;
}
export interface Decision {
  box: string;
  team: string;
  kind: Entry["kind"];
  at: number;
  accepted: boolean;
  reason: string;
  from: Location | null;
  current: Location | null;
  evidence: Origin;
  form: EncodingForm;
  alternatives: EvidenceAlternative[];
}
export type InputStatus = "accepted" | "duplicate" | "incomplete" | "conflicted" | "wrong_shift" | "unknown_team";
export interface InputSummary {
  input: string;
  team: string | null;
  batch: string | null;
  digest: string;
  size: number;
  records: number;
  state: InputStatus;
  form?: EncodingForm;
  frames?: number;
  members?: number;
  /** Labels of other archives in the same team/batch carrying the same
   * ordered member content in a different wire representation. */
  equivalent?: string[];
}
export interface SourceMemberView {
  input: string;
  form: EncodingForm;
  seq: number | null;
  box: string | null;
  at: number | null;
  kind: string | null;
  params: Record<string, string>;
}
export interface DisputeMember {
  position: number;
  seq: number | null;
  fields: string[];
  reference: SourceMemberView | null;
  reports: SourceMemberView[];
  /** Source labels whose member content diverges from the reference. */
  divergent: string[];
  message: string;
}
export interface SourceDispute {
  team: string;
  batch: string;
  reference: string;
  sources: string[];
  members: DisputeMember[];
}
export interface Capacity {
  kind: "origin" | "van" | "tent";
  site: string;
  limit: number;
  count: number;
  maxUsed: number;
}
export interface Replay {
  active: Item[];
  decisions: Decision[];
  inputs: InputSummary[];
  missingTeams: string[];
  capacity: Capacity[];
  ready: boolean;
  /** Member-level disagreements between same team/batch representations. */
  disputes: SourceDispute[];
  /** Alias of disputes for callers using the conflict naming. */
  conflicts: SourceDispute[];
}
interface Work {
  entry: Entry;
  header: Header;
  alternatives: EvidenceAlternative[];
}

function memberView(file: Archive, position: number): SourceMemberView | null {
  const entry = file.rows[position];
  if (!entry) return null;
  const signature: MemberSignature = memberSignature(entry);
  return { input: file.input, form: entry.form ?? file.form, seq: signature.seq, box: signature.box,
    at: signature.at, kind: signature.kind, params: signature.params };
}

function describeDifference(field: string, base: SourceMemberView | null, other: SourceMemberView | null): string {
  if (field === "length" || !base || !other) {
    return "member present in only one source";
  }
  if (field === "box") return `box ${base.box ?? "∅"} vs ${other.box ?? "∅"}`;
  if (field === "at") return `time ${base.at ?? "∅"} vs ${other.at ?? "∅"}`;
  if (field === "action") return `action ${base.kind ?? "∅"} vs ${other.kind ?? "∅"}`;
  return `${field} ${base.params[field] ?? "∅"} vs ${other.params[field] ?? "∅"}`;
}

function buildDispute(team: string, batch: string, group: Archive[]): SourceDispute {
  const reference = group[0]!;
  const byPosition = new Map<number, DisputeMember>();
  for (const peer of group.slice(1)) {
    for (const diff of diffMemberLists(reference.rows, peer.rows)) {
      let report = byPosition.get(diff.position);
      if (!report) {
        const reports = group.map(file => memberView(file, diff.position)).filter((v): v is SourceMemberView => v !== null);
        report = {
          position: diff.position, seq: diff.seq, fields: [...diff.fields],
          reference: memberView(reference, diff.position),
          reports, divergent: [], message: "",
        };
        byPosition.set(diff.position, report);
      }
      if (!report.divergent.includes(peer.input)) report.divergent.push(peer.input);
      for (const field of diff.fields) {
        if (!report.fields.includes(field)) report.fields.push(field);
      }
    }
  }
  const members = [...byPosition.values()].sort((a, b) => a.position - b.position);
  for (const member of members) {
    const divergentViews = member.reports.filter(view => member.divergent.includes(view.input));
    const details = divergentViews.map(view =>
      `${view.input}: ` + member.fields.map(field => describeDifference(field, member.reference, view)).join("; "));
    member.message = `member ${member.position + 1}` + (member.seq === null ? "" : ` (seq ${member.seq})`) +
      ` disagrees across sources [${group.map(file => file.input).join(", ")}]; divergence at ${details.join(" | ")}`;
  }
  return { team, batch, reference: reference.input, sources: group.map(file => file.input), members };
}

function gather(policy: Policy, archives: Archive[]): { work: Work[]; sources: InputSummary[]; disputes: SourceDispute[] } {
  const ordered = archives.slice().sort((a, b) => byKey(a.input, b.input));
  if (new Set(ordered.map(a => a.input)).size !== ordered.length) {
    throw new Error("each archive needs a distinct input label");
  }
  const states = new Map<string, InputSummary>();
  const eligible: Archive[] = [];
  for (const file of ordered) {
    const info: InputSummary = { input: file.input, team: file.header?.team ?? null,
      batch: file.header?.batch ?? null, digest: file.digest, size: file.size, records: file.rows.length,
      state: "incomplete", form: file.form, frames: file.frames, members: file.members };
    states.set(file.input, info);
    if (!file.complete || !file.header) {
      continue;
    }
    const h = file.header;
    if (h.shift !== policy.label || !policy.requiredTeams.includes(h.team)) {
      info.state = h.shift !== policy.label ? "wrong_shift" : "unknown_team";
      continue;
    }
    eligible.push(file);
  }
  const groups = new Map<string, Archive[]>();
  for (const file of eligible) {
    const id = file.header!.team + "/" + file.header!.batch;
    const group = groups.get(id) ?? [];
    group.push(file);
    groups.set(id, group);
  }
  const work: Work[] = [];
  const disputes: SourceDispute[] = [];
  for (const [id, group] of groups) {
    const [team, batch] = id.split("/");
    // Partition by ordered member content, never by batch label or file digest
    // alone. Byte-identical copies and frame/group representations of the
    // same batch land in one content class.
    const classes = new Map<string, Archive[]>();
    for (const file of group) {
      const key = contentFingerprint(file.rows);
      const bucket = classes.get(key) ?? [];
      bucket.push(file);
      classes.set(key, bucket);
    }
    if (classes.size > 1) {
      // Genuine member contradictions: keep every source pending and record
      // exactly which label diverges on which member field.
      for (const row of group) {
        states.get(row.input)!.state = "conflicted";
      }
      disputes.push(buildDispute(team, batch, group));
      continue;
    }
    const original = group[0]!;
    const labels = group.map(row => row.input);
    for (const [i, row] of group.entries()) {
      const info = states.get(row.input)!;
      info.state = i === 0 ? "accepted" : "duplicate";
      info.equivalent = labels.filter(label => label !== row.input);
    }
    for (let i = 0; i < original.rows.length; i++) {
      const entry = original.rows[i]!;
      const alternatives: EvidenceAlternative[] = [];
      for (const peer of group.slice(1)) {
        const peerEntry = peer.rows[i];
        if (peerEntry) {
          alternatives.push({ input: peer.input, form: peerEntry.form ?? peer.form, evidence: peerEntry.evidence });
        }
      }
      work.push({ entry, header: original.header!, alternatives });
    }
  }
  return { work, sources: [...states.values()], disputes };
}

function activeLocation(loc: Location): loc is Extract<Location, { kind: "origin" | "van" | "tent" }> {
  return loc.kind === "origin" || loc.kind === "van" || loc.kind === "tent";
}
const deskKey = (kind: string, id: string) => kind + ":" + id;

class DeskBook {
  readonly boxes = new Map<string, Item>();
  private readonly stubs = new Set<string>();
  private readonly waves: Map<string, Wave>;
  private readonly runs: Map<string, Run>;
  private readonly stock = new Map<string, Capacity>();
  private readonly roles: Map<string, Set<MoveKind>> | undefined;

  constructor(policy: Policy) {
    this.waves = new Map(policy.waves.map(w => [w.id, w]));
    this.runs = new Map(policy.runs.map(run => [run.id, run]));
    this.roles = policy.teamRules && new Map(policy.teamRules.map(rule => [rule.team, new Set(rule.actions)]));
    for (const kind of ["origin", "van", "tent"] as const) {
      for (const site of policy[kind === "origin" ? "origin" : kind === "van" ? "vans" : "tents"]) {
        this.stock.set(deskKey(kind, site.id), { kind, site: site.id, limit: site.capacity, count: 0, maxUsed: 0 });
      }
    }
  }

  capacities(): Capacity[] {
    return [...this.stock.values()].sort((a, b) => byKey(a.kind, b.kind) || byKey(a.site, b.site));
  }

  private destination(entry: Entry, before?: Item): Location | string {
    if (entry.kind === "receive") {
      const wave = this.waves.get(entry.wave);
      if (before) return "existing_box";
      if (!wave || wave.origin !== entry.origin) return "origin_wave";
      if (!includesTime(wave.checkIn, entry.at)) return "intake_window";
      if (this.stubs.has(entry.stub)) return "used_stub";
      return { kind: "origin", id: entry.origin };
    }
    if (!before) return "unknown_box";
    const loc = before.location;
    if (entry.kind === "load") {
      const run = this.runs.get(entry.run);
      if (!run || !run.waves.includes(before.wave)) return "route_wave";
      if (loc.kind !== "origin") return "expected_origin";
      if (!includesTime(run.loading, entry.at)) return "loading_window";
      return { kind: "van", id: run.van, run: run.id };
    }
    if (entry.kind === "unload") {
      const run = this.runs.get(entry.run);
      if (!run || run.tent !== entry.tent) return "route_tent";
      if (loc.kind !== "van" || loc.run !== run.id || loc.id !== run.van) return "expected_van";
      if (!includesTime(run.dropoff, entry.at)) return "dropoff_window";
      return { kind: "tent", id: entry.tent, run: run.id };
    }
    if (entry.kind === "claim") {
      const wave = this.waves.get(before.wave)!;
      if (loc.kind !== "tent" || loc.id !== entry.tent) return "expected_tent";
      if (entry.stub !== before.stub) return "wrong_stub";
      if (!includesTime(wave.pickup, entry.at)) return "pickup_window";
      return { kind: "claimed", id: entry.tent };
    }
    if (loc.kind !== "origin" || loc.id !== entry.origin) return "expected_origin";
    if (!includesTime(this.waves.get(before.wave)!.checkIn, entry.at)) return "intake_window";
    return { kind: "cancelled", id: entry.origin };
  }

  allows(item: Work): boolean {
    return !this.roles || Boolean(this.roles.get(item.header.team)?.has(item.entry.kind));
  }

  move(item: Work, concurrent: boolean): Decision {
    const { header, entry } = item;
    const before = this.boxes.get(entry.box);
    const info: Decision = { box: entry.box, team: header.team, kind: entry.kind,
      at: entry.at, accepted: false, reason: "", from: before?.location ?? null, current: before?.location ?? null,
      evidence: entry.evidence, form: entry.form ?? "frames", alternatives: item.alternatives ?? [] };
    const target = !this.allows(item) ? "team_action"
      : concurrent ? "simultaneous_box" : this.destination(entry, before);
    if (typeof target === "string") {
      info.reason = target;
      return info;
    }
    const stock = activeLocation(target) ? this.stock.get(deskKey(target.kind, target.id)) : undefined;
    if (stock && stock.count >= stock.limit) {
      info.reason = "capacity";
      return info;
    }
    if (before && activeLocation(before.location)) {
      this.stock.get(deskKey(before.location.kind, before.location.id))!.count--;
    }
    if (stock) {
      stock.count++;
      stock.maxUsed = Math.max(stock.maxUsed, stock.count);
    }
    const updated: Item = entry.kind === "receive"
      ? { id: entry.box, wave: entry.wave, stub: entry.stub, first: entry.evidence, latest: entry.evidence,
        at: entry.at, location: target }
      : { ...before!, latest: entry.evidence, at: entry.at, location: target };
    this.stubs.add(updated.stub);
    this.boxes.set(entry.box, updated);
    info.accepted = true;
    info.current = target;
    info.reason = entry.kind;
    return info;
  }
}

export function replay(policy: Policy, archives: Archive[], through = Number.MAX_SAFE_INTEGER): Replay {
  const { work: all, sources, disputes } = gather(policy, archives);
  const work = all.filter(row => row.entry.at <= through);
  const state = new DeskBook(policy);
  const conflict = new Map<string, number>();
  const atBox = (work: Work) => work.entry.at + "/" + work.entry.box;
  for (const item of work) {
    if (!state.allows(item)) continue;
    const key = atBox(item);
    conflict.set(key, (conflict.get(key) ?? 0) + 1);
  }
  work.sort((a, b) => a.entry.at - b.entry.at || byKey(a.header.team, b.header.team)
    || byKey(a.header.batch, b.header.batch) || a.entry.seq - b.entry.seq);
  const decisions = work.map(row => state.move(row, conflict.get(atBox(row))! > 1));
  const accepted = new Set(sources.filter(row => row.state === "accepted").map(row => row.team));
  const missingTeams = policy.requiredTeams.filter(team => !accepted.has(team));
  return {
    active: [...state.boxes.values()].sort((a, b) => byKey(a.id, b.id)), decisions, inputs: sources,
    missingTeams, capacity: state.capacities(),
    ready: missingTeams.length === 0 && sources.every(row => ["accepted", "duplicate"].includes(row.state))
      && disputes.length === 0 && !decisions.some(row => row.reason === "simultaneous_box"),
    disputes, conflicts: disputes,
  };
}
