import assert from "node:assert/strict";
import test from "node:test";
import { report } from "../src/reports/snapshot.js";
import { readSurvey, reconcileSurvey } from "../src/reports/survey.js";
import { base, policy } from "./data.js";

function count(kind: string, id: string, boxes: string[], sealed = true) {
  return { kind, id, boxes, sealed };
}

const complete = [
  count("origin", "GateOne", []),
  count("origin", "GateTwo", []),
  count("van", "VanA", ["Yellow"]),
  count("van", "VanB", []),
  count("tent", "TentEast", ["Blue"]),
  count("tent", "TentWest", ["Quiet"]),
];

test("a full physical count compares historical locations before the later claim occurred", () => {
  const historical = report(policy, base(), 43);
  const survey = readSurvey({ shift: "RelayDay", at: 43, counts: complete }, historical.policy);
  const status = reconcileSurvey(historical.policy, historical.result, survey);
  assert.equal(status.status, "aligned");
  assert.deepEqual(status.untouched, ["Blue", "Quiet", "Yellow"]);
  assert.deepEqual(status.issues, []);
  assert.equal(status.desks.find(d => d.site.id === "VanA")!.observedCount, 1);
  const later = report(policy, base(), 52);
  assert.throws(() => reconcileSurvey(later.policy, later.result, survey), /historical custody/);
});

test("a partially entered count never reports temporary zeros as missing items", () => {
  const historical = report(policy, base(), 43);
  const input = complete.map(row => row.id === "TentEast" ? { ...row, sealed: false, boxes: [] } : row);
  const check = reconcileSurvey(historical.policy, historical.result,
    readSurvey({ shift: "RelayDay", at: 43, counts: input }, historical.policy));
  assert.equal(check.status, "provisional");
  assert.deepEqual(check.issues.map(row => [row.box, row.status]), [["Blue", "not_counted"]]);
  assert.equal(check.desks.find(row => row.site.id === "TentEast")!.observedCount, null);
  assert.deepEqual(check.desks.find(row => row.site.id === "TentEast")!.missing, []);
});

test("closed counts explain duplicates, wrong place, retired and unknown packages", () => {
  const historic = report(policy, base(), 65);
  const modified = complete.map(row => {
    if (row.id === "VanB") return { ...row, boxes: ["Unknown", "Quiet", "Yellow"] };
    if (row.id === "TentWest") return { ...row, boxes: [] };
    return row;
  });
  const result = reconcileSurvey(historic.policy, historic.result, readSurvey({
    shift: "RelayDay", at: 65, counts: modified,
  }, historic.policy));
  assert.equal(result.status, "has_differences");
  assert.deepEqual(result.issues.map(r => [r.box, r.status]),
    [["Blue", "already_returned"], ["Quiet", "wrong_site"], ["Unknown", "not_registered"], ["Yellow", "multiple_sites"]]);
  assert.equal(result.issues[1].expected?.id, "TentWest");
  assert.equal(result.issues[1].reported[0].id, "VanB");
  assert.equal(result.issues[3].reported.length, 2);
  assert.ok(result.issues[3].evidence?.digest);
});

test("the same desk or same box within one count cannot be declared twice", () => {
  const current = report(policy, base()).policy;
  assert.throws(() => readSurvey({ shift: "RelayDay", at: 50, counts: [complete[0], complete[0]] }, current),
    /more than one count/);
  assert.throws(() => readSurvey({ shift: "RelayDay", at: 50, counts: [count("van", "VanA", ["Box", "Box"])] }, current),
    /repeats a scanned box/);
  assert.throws(() => readSurvey({ shift: "OtherDay", at: 50, counts: [] }, current), /different shift/);
});
