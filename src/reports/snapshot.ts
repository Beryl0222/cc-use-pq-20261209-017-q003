import { createHash, randomUUID } from "node:crypto";
import { link, open, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fields, parsePolicy, record, type Policy } from "../custody/policy.js";
import { replay, type Replay } from "../custody/replay.js";
import { checkOriginal, readArchive, type Archive, type Origin } from "../intake/archive.js";
import { digest, MAX_PAYLOAD } from "../intake/wire.js";
import { inventory, type Inventory } from "./inventory.js";

export interface Source {
  input: string;
  path: string;
}
export interface Report {
  policy: Policy;
  result: Replay;
  inventory: Inventory;
  problems: { input: string; faults: Archive["faults"] }[];
}
const FILE_LIMIT = 160;
const ROW_LIMIT = 200_000;

export function canonical(value: unknown, depth = 0): string {
  if (depth > 48) {
    throw new Error("output value exceeds supported depth");
  }
  if (Array.isArray(value)) {
    return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const rows = Object.entries(value).sort(([first], [next]) => first < next ? -1 : first > next ? 1 : 0);
    return "{" + rows.map(([k, v]) => JSON.stringify(k) + ":" + canonical(v, depth + 1)).join(",") + "}";
  }
  const scalar = JSON.stringify(value);
  if (typeof scalar !== "string") {
    throw new Error("unsupported manifest value");
  }
  return scalar;
}

export function report(raw: unknown, input: Archive[], through?: number): Report {
  const policy = parsePolicy(raw);
  const result = replay(policy, input, through);
  const problems = input.filter(row => row.faults.length !== 0)
    .map(({ input, faults }) => ({ input, faults })).sort((a, b) => a.input.localeCompare(b.input, "en"));
  return { policy, result, inventory: inventory(policy, result), problems };
}

export async function readReport(raw: unknown, sources: Source[], width: number, through?: number): Promise<Report> {
  if (!Number.isInteger(width) || width < 1 || width > 1024 * 1024) {
    throw new Error("invalid read width");
  }
  if (sources.length === 0 || sources.length > FILE_LIMIT ||
     new Set(sources.map(s => s.input)).size !== sources.length) {
    throw new Error("provide distinct archive inputs");
  }
  const files: Archive[] = [];
  let count = 0;
  for (const { input, path } of sources) {
    const from = await readArchive(input, path, width);
    count += from.rows.length + from.faults.length;
    if (count > ROW_LIMIT) {
      throw new Error("total archive record count exceeds limit");
    }
    files.push(from);
  }
  return report(raw, files, through);
}

interface SnapshotBox {
  id: string;
  wave: string;
  at: number;
  location: Replay["active"][number]["location"];
  first: Origin;
  latest: Origin;
}
export interface Snapshot {
  version: 1;
  shift: string;
  sourcePolicy: string;
  archives: Replay["inputs"];
  inventory: Inventory;
  boxes: SnapshotBox[];
  decisions: string;
  sha256: string;
}
const labels = ["version", "shift", "sourcePolicy", "archives", "inventory", "boxes", "decisions", "sha256"];

export function issue(report: Report): Snapshot {
  if (!report.result.ready) {
    throw new Error("all teams must submit matching complete evidence before signing");
  }
  const { result, policy } = report;
  const payload: Omit<Snapshot, "sha256"> = {
    version: 1, shift: policy.label, sourcePolicy: digest(canonical(policy)), archives: result.inputs,
    inventory: report.inventory, boxes: result.active.map(({ id, wave, at, location, first, latest }) =>
      ({ id, wave, at, location, first, latest })),
    decisions: digest(canonical(result.decisions)),
  };
  return { ...payload, sha256: digest(canonical(payload)) };
}

export function verify(report: Report, unknown: unknown): { valid: boolean; differences: string[] } {
  if (!report.result.ready) return { valid: false, differences: ["sources_not_ready"] };
  const candidate = record(unknown, "signed list");
  fields(candidate, labels, "signed list");
  const { sha256, ...rest } = candidate;
  const expected = issue(report);
  const differences = [];
  if (sha256 !== digest(canonical(rest))) differences.push("sha256");
  for (const label of labels.filter(value => value !== "sha256") as (keyof Snapshot)[]) {
    if (!Object.hasOwn(rest, label) || canonical(rest[label]) !== canonical(expected[label])) {
      differences.push(label);
    }
  }
  return { valid: differences.length === 0, differences };
}

export async function original(ref: Origin, source: Source[]): Promise<Buffer> {
  const match = source.find(item => item.input === ref.input);
  const bytes = ref.upper - ref.lower;
  if (!match || !Number.isSafeInteger(ref.lower) || !Number.isSafeInteger(ref.upper) || ref.lower < 0 ||
      bytes < 1 || bytes > MAX_PAYLOAD + 42) {
    throw new Error("invalid evidence reference");
  }
  const file = await open(match.path, "r");
  const output = Buffer.alloc(bytes);
  try {
    for (let at = 0; at < bytes;) {
      const { bytesRead } = await file.read(output, at, bytes - at, ref.lower + at);
      if (!bytesRead) throw new Error("original evidence incomplete");
      at += bytesRead;
    }
  } finally {
    await file.close();
  }
  checkOriginal(ref, output);
  return output;
}

export async function writeNew(path: string, contents: Uint8Array | string): Promise<void> {
  const partial = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  try {
    await writeFile(partial, contents, { flag: "wx", mode: 0o600 });
    await link(partial, path);
  } finally {
    await unlink(partial).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export function hashReport(value: Report): string {
  const hash = createHash("sha256");
  const commit = (label: string, item: unknown) => {
    hash.update(label + "\0");
    hash.update(canonical(item));
    hash.update("\0");
  };
  commit("policy", value.policy);
  commit("inputs", value.result.inputs);
  commit("missingTeams", value.result.missingTeams);
  commit("ready", value.result.ready);
  commit("capacity", value.result.capacity);
  for (const decision of value.result.decisions) commit("decision", decision);
  for (const box of value.result.active) commit("box", box);
  commit("inventory", value.inventory);
  commit("problems", value.problems);
  return hash.digest("hex");
}
