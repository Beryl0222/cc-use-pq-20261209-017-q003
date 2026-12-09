export const END_OF_DAY = 86_400_000;
const idPattern = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

export function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(name + " must be an object");
  }
  return value as Record<string, unknown>;
}

export function fields(value: Record<string, unknown>, allowed: readonly string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(name + " has unknown field " + key);
    }
  }
}

export function key(value: unknown, name: string): string {
  if (typeof value !== "string" || !idPattern.test(value)) {
    throw new Error(name + " must be a short archive identifier");
  }
  return value;
}

export function whole(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + " must be an integer within limits");
  }
  return value;
}

function list(value: unknown, name: string, max = 512): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > max) {
    throw new Error(name + " must contain a bounded nonempty list");
  }
  return value;
}

function ordered<T>(values: T[], identity: (value: T) => string, where: string): T[] {
  if (new Set(values.map(identity)).size !== values.length) {
    throw new Error("duplicate " + where);
  }
  return values.sort((a, b) => byKey(identity(a), identity(b)));
}

export const byKey = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

export interface Window {
  first: number;
  until: number;
}
interface Desk {
  id: string;
  capacity: number;
}
export interface Wave {
  id: string;
  checkIn: Window;
  pickup: Window;
  origin: string;
}
export interface Run {
  id: string;
  van: string;
  tent: string;
  waves: string[];
  loading: Window;
  dropoff: Window;
}
export const moveKinds = ["receive", "load", "unload", "claim", "cancel"] as const;
export type MoveKind = typeof moveKinds[number];

export interface TeamRule {
  team: string;
  actions: MoveKind[];
}

export interface Policy {
  label: string;
  origin: Desk[];
  vans: Desk[];
  tents: Desk[];
  waves: Wave[];
  runs: Run[];
  requiredTeams: string[];
  teamRules?: TeamRule[];
}

function window(val: unknown, name: string): Window {
  const v = record(val, name);
  fields(v, ["first", "until"], name);
  const first = whole(v.first, name + " first", 0, END_OF_DAY - 1);
  return { first, until: whole(v.until, name + " until", first + 1, END_OF_DAY) };
}

function desks(values: unknown, label: string): Desk[] {
  return ordered(list(values, label).map(value => {
    const v = record(value, label);
    fields(v, ["id", "capacity"], label);
    return { id: key(v.id, label + " ID"), capacity: whole(v.capacity, label + " capacity", 1, 30_000) };
  }), row => row.id, label);
}

function wave(value: unknown, known: Set<string>): Wave {
  const v = record(value, "wave");
  fields(v, ["id", "checkIn", "pickup", "origin"], "wave");
  const origin = key(v.origin, "origin");
  if (!known.has(origin)) {
    throw new Error("wave origin is unregistered");
  }
  const checkIn = window(v.checkIn, "checkIn");
  const pickup = window(v.pickup, "pickup");
  if (pickup.first < checkIn.until) {
    throw new Error("wave pickup overlaps check-in");
  }
  return { id: key(v.id, "wave"), checkIn, pickup, origin };
}

function route(value: unknown, known: Policy): Run {
  const v = record(value, "route");
  fields(v, ["id", "van", "tent", "waves", "loading", "dropoff"], "route");
  const van = key(v.van, "van");
  const tent = key(v.tent, "tent");
  if (!known.vans.some(row => row.id === van) || !known.tents.some(row => row.id === tent)) {
    throw new Error("route does not identify registered endpoints");
  }
  const waves = ordered(list(v.waves, "route waves").map(w => key(w, "wave ID")), x => x, "route wave");
  if (waves.some(w => !known.waves.some(row => row.id === w))) {
    throw new Error("route references nonexistent wave");
  }
  const loading = window(v.loading, "loading");
  const dropoff = window(v.dropoff, "dropoff");
  if (dropoff.first < loading.until) {
    throw new Error("route loading and unloading windows overlap");
  }
  return { id: key(v.id, "route"), van, tent, waves, loading, dropoff };
}

function readTeamRules(value: unknown, requiredTeams: string[]): TeamRule[] {
  const roles = list(value, "team rules").map(value => {
    const row = record(value, "team rule");
    fields(row, ["team", "actions"], "team rule");
    const team = key(row.team, "rule team");
    if (!requiredTeams.includes(team)) {
      throw new Error("rule refers to a team outside the shift");
    }
    const actions = list(row.actions, "allowed actions", moveKinds.length).map(action => {
      const kind = moveKinds.find(value => value === action);
      if (!kind) {
        throw new Error("unknown movement in a team rule");
      }
      return kind;
    });
    return { team, actions: ordered(actions, x => x, "team action") };
  });
  if (roles.length !== requiredTeams.length) {
    throw new Error("team rules must cover every required team");
  }
  return ordered(roles, row => row.team, "team rule");
}

export function parsePolicy(value: unknown): Policy {
  const v = record(value, "policy");
  fields(v, ["label", "origin", "vans", "tents", "waves", "runs", "requiredTeams", "teamRules"], "policy");
  const origin = desks(v.origin, "origin");
  const names = new Set(origin.map(row => row.id));
  const p: Policy = {
    label: key(v.label, "policy label"), origin, vans: desks(v.vans, "van"), tents: desks(v.tents, "tent"),
    waves: ordered(list(v.waves, "waves").map(item => wave(item, names)), row => row.id, "wave"),
    runs: [],
    requiredTeams: ordered(list(v.requiredTeams, "teams").map(t => key(t, "team")), x => x, "team"),
  };
  p.runs = ordered(list(v.runs, "runs").map(item => route(item, p)), row => row.id, "route");
  if (v.teamRules !== undefined) {
    p.teamRules = readTeamRules(v.teamRules, p.requiredTeams);
  }
  const ranges = new Map<string, Run[]>();
  for (const run of p.runs) {
    const bucket = ranges.get(run.van) ?? [];
    bucket.push(run);
    ranges.set(run.van, bucket);
  }
  for (const runs of ranges.values()) {
    runs.sort((a, b) => a.loading.first - b.loading.first);
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].loading.first < runs[i - 1].dropoff.until) {
        throw new Error("same van has overlapping runs");
      }
    }
  }
  return p;
}

export function includesTime(window: Window, at: number): boolean {
  return window.first <= at && at < window.until;
}
