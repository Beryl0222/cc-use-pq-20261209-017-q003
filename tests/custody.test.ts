import assert from "node:assert/strict";
import test from "node:test";
import { parsePolicy } from "../src/custody/policy.js";
import { counterView } from "../src/reports/inventory.js";
import { report, issue, canonical, verify, hashReport } from "../src/reports/snapshot.js";
import { difference } from "../src/reports/compare.js";
import { base, bytes, cancel, claim, load, parse, policy, receive, shifts, unload, type Movement } from "./data.js";

const station = (label: string, team: string, rows: Movement[], batch = "BatchOne") =>
  parse(label, bytes(team, rows, batch), [1, 27]);
const run = (inputs = base()) => report(policy, inputs);

test("policy rejects route time overlap, invalid shifts and unknown team duplicates", () => {
  const route = policy.runs[0];
  assert.throws(() => parsePolicy({ ...policy, runs: [{ ...route, tent: "Missing" }] }), /registered endpoints/);
  assert.throws(() => parsePolicy({ ...policy, runs: [{ ...route, waves: ["Unknown"] }] }), /nonexistent wave/);
  assert.throws(() => parsePolicy({ ...policy, runs: [route, { ...route, id: "Copy" }] }), /overlapping runs/);
  assert.throws(() => parsePolicy({ ...policy, waves: [{ ...policy.waves[0], pickup: { first: 19, until: 80 } }] }), /overlaps/);
  assert.throws(() => parsePolicy({ ...policy, requiredTeams: ["Counter", "Counter"] }), /duplicate team/);
  assert.deepEqual(parsePolicy({ ...policy, runs: [...policy.runs].reverse() }), parsePolicy(policy));
});

test("interleaved teams converge on each object's final location and each station's balance", () => {
  const full = run();
  assert.equal(full.result.ready, true);
  assert.deepEqual(full.result.active.map(box => [box.id, box.location.kind, box.location.id]),
    [["Blue", "claimed", "TentEast"], ["Quiet", "tent", "TentWest"], ["Yellow", "van", "VanA"]]);
  assert.deepEqual(full.inventory.waves, [
    { wave: "WaveEarly", received: 2, atOrigin: 0, loaded: 1, atTent: 0, claimed: 1, cancelled: 0 },
    { wave: "WaveLate", received: 1, atOrigin: 0, loaded: 0, atTent: 1, claimed: 0, cancelled: 0 },
  ]);
  const east = full.inventory.journeys.find(item => item.run === "RouteEast")!;
  assert.deepEqual([east.loaded, east.unloaded, east.inTransit, east.delivered], [2, 1, ["Yellow"], ["Blue"]]);
  const a = full.result.capacity.find(item => item.site === "VanA")!;
  assert.deepEqual([a.count, a.maxUsed, a.limit], [1, 2, 2]);
  assert.equal(full.inventory.remaining, 2);
  assert.equal(full.inventory.closed, 1);
  assert.deepEqual(full, run(base(1).reverse()));
});

test("wrong wave, desk, windows and reused ticket do not mutate received stock", () => {
  const moves = [
    receive("Blue", 1),
    { ...receive("WrongGate", 2), origin: "GateTwo" } as Movement,
    receive("Dup", 3, "StubBlue"),
    receive("Blue", 4, "StubOther"),
    receive("Late", 20),
    receive("Quiet", 22, "StubQuiet", true),
  ];
  const full = run([station("Gate", "Intake", moves)]);
  assert.deepEqual(full.result.decisions.map(item => item.reason), [
    "receive", "origin_wave", "used_stub", "existing_box", "intake_window", "receive",
  ]);
  assert.deepEqual(full.result.active.map(item => item.id), ["Blue", "Quiet"]);
  assert.equal(full.inventory.remaining, 2);
  assert.deepEqual(full.result.missingTeams, ["Counter", "Transit"]);
});

test("capacity rejects a third load without losing it at check-in", () => {
  const intake = [receive("Blue", 1), receive("Cyan", 2), receive("Pink", 3)];
  const transfer = [load("Pink", 13), load("Blue", 17), load("Cyan", 18), load("Pink", 19),
    unload("Blue", 30), unload("Pink", 31)];
  const full = run([station("Gate", "Intake", intake), station("Route", "Transit", transfer)]);
  assert.deepEqual(full.result.decisions.slice(3).map(item => item.reason),
    ["loading_window", "load", "load", "capacity", "unload", "expected_van"]);
  const pink = full.result.active.find(box => box.id === "Pink")!;
  assert.equal(pink.location.kind, "origin");
  assert.equal(full.result.capacity.find(row => row.site === "GateOne")!.count, 1);
  assert.equal(full.result.capacity.find(row => row.site === "VanA")!.maxUsed, 2);
});

test("invalid unload and incorrect timing preserve the actual van and route", () => {
  const full = run([
    station("I", "Intake", [receive("Blue", 1)]),
    station("T", "Transit", [load("Blue", 16), unload("Blue", 29), unload("Blue", 31, "RouteEast", "TentWest"),
      unload("Blue", 37, "RouteWest", "TentWest"), unload("Blue", 40)]),
  ]);
  assert.deepEqual(full.result.decisions.map(item => item.reason), [
    "receive", "load", "dropoff_window", "route_tent", "expected_van", "dropoff_window",
  ]);
  assert.deepEqual(full.result.active[0].location, { kind: "van", id: "VanA", run: "RouteEast" });
  assert.deepEqual(full.inventory.journeys[0].inTransit, ["Blue"]);
});

test("counter accepts exact tent and stub only during the applicable wave window", () => {
  const exceptions = [claim("Blue", 39), claim("Blue", 40, "StubWrong"),
    claim("Blue", 41, "StubBlue", "TentWest"), claim("Blue", 45), claim("Blue", 46), claim("Quiet", 100, "StubQuiet", "TentWest")];
  const value = run(shifts(exceptions).map(row => parse(row.input, row.bytes)));
  assert.deepEqual(value.result.decisions.filter(item => item.kind === "claim").map(item => item.reason),
    ["pickup_window", "wrong_stub", "expected_tent", "claim", "expected_tent", "pickup_window"]);
  assert.equal(value.inventory.closed, 1);
  assert.equal(value.result.ready, true);
});

test("cancel can release a local slot but never reverses a van transfer or reuses its stub", () => {
  const value = run([
    station("Gate", "Intake", [receive("Blue", 2), receive("Cyan", 4), cancel("Blue", 5),
      receive("New", 6, "StubBlue"), cancel("Cyan", 19)]),
    station("Lorry", "Transit", [load("Cyan", 16)]),
  ]);
  assert.deepEqual(value.result.decisions.map(item => item.reason), [
    "receive", "receive", "cancel", "used_stub", "load", "expected_origin",
  ]);
  assert.equal(value.inventory.closed, 1);
  assert.equal(value.result.capacity.find(row => row.site === "GateOne")!.count, 0);
});

test("duplicate file labels error, byte-identical archive duplicates do not reinterpret movements", () => {
  const copies = base();
  const duplicate = { ...copies[0], input: "Mirror" };
  const ready = run([duplicate, ...copies]);
  assert.equal(ready.result.inputs.find(row => row.input === "Mirror")!.state, "duplicate");
  assert.equal(ready.result.decisions.length, 9);
  assert.deepEqual(ready.result.active, run().result.active);
  assert.throws(() => run([copies[0], copies[0]]), /distinct/);
  const inconsistent = station("Conflict", "Intake", [receive("Red", 5)]);
  const blocked = run([inconsistent, ...copies]);
  assert.equal(blocked.result.ready, false);
  assert.ok(blocked.result.inputs.filter(x => x.team === "Intake").every(x => x.state === "conflicted"));
  assert.equal(blocked.result.active.length, 0);
});

test("earliest unreadable packet, different shift and unrelated team cannot change storage", () => {
  const partial = shifts()[0];
  const stray = parse("Stray", bytes("Local", [receive("Wrong", 5)]));
  const wrong = parse("Wrong", bytes("Intake", [receive("Wrong", 5)], "Old", "PriorDay"));
  const missing = parse(partial.input, partial.bytes.subarray(0, -8));
  const full = run([missing, stray, wrong, ...base().slice(1)]);
  assert.deepEqual(full.result.missingTeams, ["Intake"]);
  assert.equal(full.result.inputs.find(r => r.input === "Stray")!.state, "unknown_team");
  assert.equal(full.result.inputs.find(r => r.input === "Wrong")!.state, "wrong_shift");
  assert.deepEqual(full.problems[0].faults.map(r => r.code), ["incomplete", "missing_seal"]);
  assert.equal(full.result.active.length, 0);
  assert.throws(() => issue(full), /all teams/);
});

test("same-instant claims are marked conflicting as a group, without inventing a winner", () => {
  const full = run([...base().slice(0, 2), station("One", "Counter", [claim("Blue", 50)]),
    station("Two", "Counter", [claim("Blue", 50)], "BatchTwo")]);
  const decisions = full.result.decisions.filter(row => row.kind === "claim");
  assert.ok(decisions.every(row => row.reason === "simultaneous_box"));
  assert.equal(full.result.ready, false);
  assert.equal(full.result.active.find(row => row.id === "Blue")!.location.kind, "tent");
  assert.deepEqual(run([...base().slice(0, 2), station("One", "Counter", [claim("Blue", 50)])]).inventory.closed, 1);
});

test("as-of counter displays stock at the chosen time and no future return", () => {
  const inputs = base();
  const at17 = report(policy, inputs, 17);
  const at39 = report(policy, inputs, 39);
  const at45 = report(policy, inputs, 45);
  assert.equal(counterView(at17.policy, at17.result, "WaveEarly", 17)[0].state, "call_dispatch");
  assert.equal(counterView(at39.policy, at39.result, "WaveEarly", 39)[0].state, "claim_closed");
  assert.equal(counterView(at45.policy, at45.result, "WaveEarly", 45)[0].state, "collect");
  assert.equal(counterView(run().policy, run().result, "WaveEarly", 50)[0].state, "already_returned");
  assert.throws(() => counterView(at45.policy, at45.result, "NotAWave", 45), /unknown pickup wave/);
});

test("signed snapshot hides the pickup stub but authenticates original records and policy on replay", () => {
  const first = run();
  const saved = issue(first);
  assert.ok(!JSON.stringify(saved).includes("StubBlue"));
  assert.equal(saved.sha256.length, 64);
  assert.deepEqual(verify(first, saved), { valid: true, differences: [] });
  const changed = structuredClone(saved);
  changed.boxes[0].wave = "WaveLate";
  assert.deepEqual(verify(first, changed).differences, ["sha256", "boxes"]);
  assert.deepEqual(verify(run(base(1).slice(0, 2)), saved).differences, ["sources_not_ready"]);
  assert.equal(hashReport(first), hashReport(run(base(1))));
  assert.equal(canonical({ z: 1, a: ["x", 2] }), '{"a":["x",2],"z":1}');
});

test("change report identifies new evidence, actual movement and missing origin separately", () => {
  const prior = run();
  const later = run(shifts([claim("Blue", 55), claim("Quiet", 68, "StubQuiet", "TentWest")])
    .map(row => parse(row.input, row.bytes)));
  const change = difference(prior, later);
  assert.equal(change.remainingDelta, -1);
  assert.equal(change.closedDelta, 1);
  assert.deepEqual(change.changedReports, ["Desk"]);
  assert.deepEqual(change.moved.map(row => [row.box, row.reason]), [["Blue", "evidence_changed"], ["Quiet", "moved"]]);
  assert.equal(difference(later, run(base().slice(1))).moved.find(row => row.box === "Blue")!.reason, "source_lost");
  assert.deepEqual(difference(prior, prior).moved, []);
  assert.throws(() => difference(prior, report({ ...policy, label: "Other" }, [])), /matching shift/);
});

test("actions from a non-authorized team cannot preempt a valid same-time claim", () => {
  const rules = {
    ...policy,
    teamRules: [
      { team: "Intake", actions: ["receive", "cancel"] },
      { team: "Transit", actions: ["load", "unload"] },
      { team: "Counter", actions: ["claim"] },
    ],
  };
  const files = [...base(), station("Wrong", "Transit", [claim("Blue", 50)], "Misdirected")];
  const view = report(rules, files);
  assert.equal(view.result.ready, true);
  assert.equal(view.result.decisions.find(row => row.team === "Transit" && row.kind === "claim")!.reason, "team_action");
  assert.equal(view.result.active.find(row => row.id === "Blue")!.location.kind, "claimed");
  assert.throws(() => parsePolicy({ ...rules, teamRules: rules.teamRules.slice(0, 2) }), /every required team/);
});
