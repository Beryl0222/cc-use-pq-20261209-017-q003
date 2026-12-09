import { byKey, END_OF_DAY, fields, key, record, whole, type Policy } from "../custody/policy.js";
import type { Item, Replay } from "../custody/replay.js";
import type { Origin } from "../intake/archive.js";

type SiteKind = "origin" | "van" | "tent";
interface Site {
  kind: SiteKind;
  id: string;
}
interface Count {
  site: Site;
  boxes: string[];
  sealed: boolean;
}
export interface Survey {
  shift: string;
  at: number;
  counts: Count[];
}

export type IssueState =
  | "not_counted"
  | "not_seen"
  | "wrong_site"
  | "multiple_sites"
  | "already_returned"
  | "not_registered";

interface Mismatch {
  status: IssueState;
  box: string;
  expected: Site | null;
  reported: Site[];
  evidence: Origin | null;
}

interface DeskAudit {
  site: Site;
  complete: boolean;
  registeredCount: number;
  observedCount: number | null;
  agreed: string[];
  missing: string[];
  other: string[];
}

export interface SurveyResult {
  shift: string;
  at: number;
  desks: DeskAudit[];
  issues: Mismatch[];
  untouched: string[];
  status: "aligned" | "has_differences" | "provisional";
}

function array(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error(field + " must be a bounded list");
  }
  return value;
}

function siteId(place: Site): string {
  return place.kind + "/" + place.id;
}

function compareSites(a: Site, b: Site): number {
  return byKey(a.kind, b.kind) || byKey(a.id, b.id);
}

function localSites(policy: Policy): Site[] {
  const area = (kind: SiteKind, rows: { id: string }[]) => rows.map(({ id }) => ({ kind, id }));
  return [...area("origin", policy.origin), ...area("van", policy.vans), ...area("tent", policy.tents)];
}

export function readSurvey(input: unknown, policy: Policy): Survey {
  const data = record(input, "survey");
  fields(data, ["shift", "at", "counts"], "survey");
  if (data.shift !== policy.label) {
    throw new Error("survey belongs to a different shift");
  }
  const allowed = new Map(localSites(policy).map(place => [siteId(place), place]));
  const seen = new Set<string>();
  const counts = array(data.counts, "counts", allowed.size).map(value => {
    const row = record(value, "count");
    fields(row, ["kind", "id", "sealed", "boxes"], "count");
    const site = allowed.get(key(row.kind, "kind") + "/" + key(row.id, "desk id"));
    if (!site) {
      throw new Error("survey names an unknown desk");
    }
    if (seen.has(siteId(site))) {
      throw new Error("desk submitted more than one count");
    }
    seen.add(siteId(site));
    if (typeof row.sealed !== "boolean") {
      throw new Error("survey requires a true or false desk closure status");
    }
    const boxes = array(row.boxes, "boxes", 30_000).map(value => key(value, "box"));
    if (new Set(boxes).size !== boxes.length) {
      throw new Error("desk repeats a scanned box");
    }
    return { site, sealed: row.sealed, boxes: boxes.sort(byKey) };
  });
  return { shift: policy.label, at: whole(data.at, "survey time", 0, END_OF_DAY - 1),
    counts: counts.sort((a, b) => compareSites(a.site, b.site)) };
}

function presentSite(item?: Item): Site | null {
  const location = item?.location;
  if (location?.kind === "origin" || location?.kind === "van" || location?.kind === "tent") {
    return { kind: location.kind, id: location.id };
  }
  return null;
}

function confirmedObservation(counters: Map<string, Count>): Map<string, Site[]> {
  const observed = new Map<string, Site[]>();
  for (const count of counters.values()) {
    if (!count.sealed) {
      continue;
    }
    for (const box of count.boxes) {
      const sites = observed.get(box) ?? [];
      sites.push(count.site);
      observed.set(box, sites);
    }
  }
  return observed;
}

function compareLocation(
  box: string, previous: Item | undefined, reports: Site[], closed: ReadonlySet<string>,
): Mismatch | null {
  const expected = presentSite(previous);
  const evidence = previous?.latest ?? null;
  let status: IssueState;
  if (reports.length > 1) {
    status = "multiple_sites";
  } else if (!previous) {
    status = "not_registered";
  } else if (!expected && reports.length) {
    status = "already_returned";
  } else if (!expected) {
    return null;
  } else if (!reports.length) {
    status = closed.has(siteId(expected)) ? "not_seen" : "not_counted";
  } else if (siteId(expected) !== siteId(reports[0])) {
    status = "wrong_site";
  } else {
    return null;
  }
  return { box, status, expected, reported: reports.sort(compareSites), evidence };
}

function localView(
  policy: Policy, expected: Map<string, string[]>, counters: Map<string, Count>,
): DeskAudit[] {
  return localSites(policy).sort(compareSites).map(site => {
    const id = siteId(site);
    const row = counters.get(id);
    const listed = expected.get(id) ?? [];
    const complete = Boolean(row?.sealed);
    const recorded = row?.boxes ?? [];
    if (!complete) {
      return { site, complete, registeredCount: listed.length, observedCount: null,
        agreed: [], missing: [], other: [] };
    }
    const table = new Set(listed);
    const observed = new Set(recorded);
    return {
      site, complete, registeredCount: listed.length, observedCount: observed.size,
      agreed: listed.filter(value => observed.has(value)),
      missing: listed.filter(value => !observed.has(value)),
      other: recorded.filter(value => !table.has(value)),
    };
  });
}

/** Compare one checkpoint against custody state known at the same time. */
export function reconcileSurvey(policy: Policy, book: Replay, survey: Survey): SurveyResult {
  if (survey.shift !== policy.label || book.active.some(box => box.at > survey.at)) {
    throw new Error("survey time must match the historical custody view");
  }
  const counts = new Map(survey.counts.map(row => [siteId(row.site), row]));
  const declared = new Set(survey.counts.filter(row => row.sealed).map(row => siteId(row.site)));
  const observed = confirmedObservation(counts);
  const inBook = new Map(book.active.map(item => [item.id, item]));
  const expected = new Map<string, string[]>();
  for (const box of book.active) {
    const place = presentSite(box);
    if (!place) {
      continue;
    }
    const id = siteId(place);
    const slots = expected.get(id) ?? [];
    slots.push(box.id);
    expected.set(id, slots);
  }
  const issues: Mismatch[] = [];
  const untouched: string[] = [];
  for (const box of [...new Set([...inBook.keys(), ...observed.keys()])].sort(byKey)) {
    const item = inBook.get(box);
    const check = compareLocation(box, item, observed.get(box) ?? [], declared);
    if (check) {
      issues.push(check);
    } else if (presentSite(item)) {
      untouched.push(box);
    }
  }
  const desks = localView(policy, expected, counts);
  const provisional = !book.ready || desks.some(desk => !desk.complete);
  return {
    shift: survey.shift, at: survey.at, desks, issues, untouched,
    status: provisional ? "provisional" : issues.length ? "has_differences" : "aligned",
  };
}
