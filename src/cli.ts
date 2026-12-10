import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { END_OF_DAY, fields, key, parsePolicy, record, whole } from "./custody/policy.js";
import { encodeArchive } from "./intake/archive.js";
import { counterView } from "./reports/inventory.js";
import { readSurvey, reconcileSurvey } from "./reports/survey.js";
import { difference } from "./reports/compare.js";
import { hashReport, issue, original, readReport, verify, writeNew, type Source } from "./reports/snapshot.js";

const contract = {
  encode: ["fixture", "out"],
  replay: ["policy", "archive", "width", "out"],
  compare: ["policy", "archive", "widths"],
  issue: ["policy", "archive", "width", "out"],
  verify: ["policy", "archive", "width", "signed"],
  evidence: ["policy", "archive", "width", "box"],
  counter: ["policy", "archive", "width", "wave", "at"],
  diff: ["policy", "archive", "revised", "width"],
  survey: ["policy", "archive", "width", "counts"],
} as const;
type Command = keyof typeof contract;

class Flags {
  private readonly rows = new Map<string, string[]>();

  constructor(tokens: string[], keys: readonly string[]) {
    for (let i = 0; i < tokens.length; i += 2) {
      const name = tokens[i].startsWith("--") ? tokens[i].slice(2) : "";
      const value = tokens[i + 1];
      if (!keys.includes(name) || !value || value.startsWith("--")) throw new Error("invalid option " + tokens[i]);
      const saved = this.rows.get(name) ?? [];
      if (saved.length && name !== "archive" && name !== "revised") throw new Error("repeated option --" + name);
      saved.push(value);
      this.rows.set(name, saved);
    }
  }

  optional(name: string): string | undefined {
    return this.rows.get(name)?.[0];
  }

  required(name: string): string {
    const value = this.optional(name);
    if (value === undefined) throw new Error("missing --" + name);
    return value;
  }

  sources(name: string): Source[] {
    const files = this.rows.get(name) || [];
    if (files.length === 0) throw new Error("include archive inputs");
    return files.map(file => {
      const divider = file.indexOf("=");
      if (divider <= 0 || divider === file.length - 1) throw new Error("archive must be label=path");
      return { input: key(file.slice(0, divider), "label"), path: file.slice(divider + 1) };
    });
  }
}

function decimal(value: string, name: string, min: number, max: number): number {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(value)) throw new Error(name + " must be a decimal integer");
  return whole(Number(value), name, min, max);
}
const widthNumber = (text: string) => decimal(text, "width", 1, 1024 * 1024);

async function userJson(path: string): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("expected a bounded JSON file");
  return JSON.parse(await readFile(path, "utf8"));
}

const outputText = (data: unknown): string => JSON.stringify(data, null, 2) + "\n";

export async function run(args: string[]): Promise<{ data: unknown; code: number }> {
  const [command, ...rest] = args;
  const result = (data: unknown, code = 0) => ({ data, code });
  if (command === "--help" || !command) return result(contract);
  if (!Object.hasOwn(contract, command)) throw new Error("unknown task");
  const flags = new Flags(rest, contract[command as Command]);
  if (command === "encode") {
    const spec = record(await userJson(flags.required("fixture")), "fixture");
    fields(spec, ["shift", "team", "batch", "rows", "groups"], "fixture");
    const values: unknown[] = [];
    if (spec.rows !== undefined) {
      if (!Array.isArray(spec.rows)) throw new Error("fixture requires an array of rows");
      values.push(...spec.rows);
    }
    if (spec.groups !== undefined) {
      if (!Array.isArray(spec.groups)) throw new Error("fixture groups must be an array of member lists");
      for (const group of spec.groups) {
        if (!Array.isArray(group)) throw new Error("each fixture group must be an array of rows");
        values.push({ kind: "group", members: group });
      }
    }
    if (values.length === 0) throw new Error("fixture requires rows or groups");
    const packed = encodeArchive({
      shift: key(spec.shift, "shift"), team: key(spec.team, "team"), batch: key(spec.batch, "batch"),
    }, values);
    await writeNew(flags.required("out"), packed);
    return result({ bytes: packed.length });
  }
  const raw = await userJson(flags.required("policy"));
  const inputs = flags.sources("archive");
  if (command === "compare") {
    const widths = flags.required("widths").split(",").map(widthNumber);
    if (widths.length < 2 || widths.length > 8 || new Set(widths).size !== widths.length) {
      throw new Error("provide two to eight distinct widths");
    }
    const reports: string[] = [];
    for (const width of widths) {
      reports.push(hashReport(await readReport(raw, inputs, width)));
    }
    const same = reports.every(hash => hash === reports[0]);
    return result({ same, widths, digests: reports }, same ? 0 : 3);
  }
  const width = widthNumber(flags.optional("width") ?? "65536");
  const survey = command === "survey"
    ? readSurvey(await userJson(flags.required("counts")), parsePolicy(raw)) : undefined;
  const at = command === "counter" ? decimal(flags.required("at"), "time", 0, END_OF_DAY - 1) : survey?.at;
  const reviewed = await readReport(raw, inputs, width, at);
  switch (command) {
    case "replay": {
      const out = flags.optional("out");
      if (!out) return result(reviewed);
      await writeNew(out, outputText(reviewed));
      return result({ ready: reviewed.result.ready, remaining: reviewed.inventory.remaining });
    }
    case "issue": {
      const handoff = issue(reviewed);
      await writeNew(flags.required("out"), outputText(handoff));
      return result({ sha256: handoff.sha256, count: handoff.boxes.length });
    }
    case "verify": {
      const check = verify(reviewed, await userJson(flags.required("signed")));
      return result(check, check.valid ? 0 : 3);
    }
    case "evidence": {
      const box = key(flags.required("box"), "box");
      const events = reviewed.result.decisions.filter(row => row.box === box);
      if (!events.length) throw new Error("no recorded activity for box");
      const entries = [];
      for (const event of events) {
        entries.push({
          role: "adopted", source: event.evidence.input, form: event.form,
          evidence: event.evidence, event,
          raw: (await original(event.evidence, inputs)).toString("hex"),
        });
        // The same handover may exist in the other terminal representation
        // (single-action frames versus a member-list group packet).
        for (const alternative of event.alternatives) {
          entries.push({
            role: "alternate", source: alternative.evidence.input, form: alternative.form,
            evidence: alternative.evidence, event,
            raw: (await original(alternative.evidence, inputs)).toString("hex"),
          });
        }
      }
      return result({ box, entries,
        sources: [...new Set(entries.map(entry => entry.source as string))] });
    }
    case "counter":
      return result(counterView(reviewed.policy, reviewed.result, flags.required("wave"), at!));
    case "survey":
      return result(reconcileSurvey(reviewed.policy, reviewed.result, survey!));
    case "diff":
      return result(difference(reviewed, await readReport(raw, flags.sources("revised"), width)));
    default:
      throw new Error("unsupported task");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).then(({ data, code }) => {
    process.stdout.write(outputText(data));
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write(outputText({ error: (error as Error).message }));
    process.exitCode = 2;
  });
}
