import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { policy, receive, load, unload, claim, cancel } from "./data.js";

const root = await mkdtemp(join(tmpdir(), "relay-desk-accept-"));
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
function call(code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.status, code, result.stderr || result.stdout);
  return JSON.parse(code === 2 ? result.stderr : result.stdout);
}
async function write(name: string, data: unknown) {
  const path = join(root, name + ".json");
  await writeFile(path, JSON.stringify(data));
  return path;
}
async function fixture(label: string, team: string, rows: unknown[], batch = "ShiftOne") {
  const values = rows.map((row, i) => ({ ...(row as object), seq: i + 1 }));
  const definition = await write(label, { team, batch, shift: "RelayDay", rows: values });
  const path = join(root, label + ".bin");
  const response = call(0, "encode", "--fixture", definition, "--out", path);
  assert.equal(response.bytes, (await readFile(path)).length);
  return path;
}

try {
  const settings = await write("policy", policy);
  const before = await fixture("Gate", "Intake", [receive("Blue", 5), receive("Cyan", 6), receive("Amber", 7),
    cancel("Amber", 9)]);
  const moved = await fixture("Lorry", "Transit", [load("Blue", 16), load("Cyan", 18),
    unload("Blue", 31, "RouteEast", "TentWest"), unload("Blue", 32)]);
  const picked = await fixture("Desk", "Counter", [claim("Blue", 50, "Outdated"), claim("Blue", 51)]);
  const args = ["--policy", settings, "--archive", "Gate=" + before, "--archive", "Lorry=" + moved,
    "--archive", "Desk=" + picked];
  const view = call(0, "replay", ...args, "--width", "1");
  assert.equal(view.result.ready, true);
  assert.deepEqual(view.result.active.map((box: { id: string; location: { kind: string } }) => [box.id, box.location.kind]),
    [["Amber", "cancelled"], ["Blue", "claimed"], ["Cyan", "van"]]);
  assert.equal(view.inventory.journeys[0].unloaded, 1);
  assert.deepEqual(view.inventory.journeys[0].inTransit, ["Cyan"]);
  assert.deepEqual(view.inventory.failureReasons, [{ reason: "route_tent", count: 1 }, { reason: "wrong_stub", count: 1 }]);
  assert.deepEqual(call(0, "replay", ...args), view);
  assert.equal(call(0, "compare", ...args, "--widths", "1,2,37,65536").same, true);
  const at = call(0, "counter", ...args, "--wave", "WaveEarly", "--at", "49");
  assert.equal(at.find((row: { box: string }) => row.box === "Blue").state, "collect");
  assert.equal(at.find((row: { box: string }) => row.box === "Cyan").state, "call_dispatch");

  const proof = join(root, "signed.json");
  const signed = call(0, "issue", ...args, "--out", proof);
  assert.equal(signed.count, 3);
  assert.equal(call(0, "verify", ...args, "--signed", proof, "--width", "7").valid, true);
  const document = await readFile(proof, "utf8");
  assert.ok(!document.includes("StubBlue"));
  assert.match(call(2, "issue", ...args, "--out", proof).error, /EEXIST/);
  assert.equal(await readFile(proof, "utf8"), document);
  const touched = JSON.parse(document);
  touched.inventory.remaining = 0;
  const change = await write("edited", touched);
  assert.deepEqual(call(3, "verify", ...args, "--signed", change).differences, ["sha256", "inventory"]);
  const raw = call(0, "evidence", ...args, "--box", "Blue");
  assert.equal(raw.entries.length, 6);
  assert.equal(raw.entries[3].event.current.kind, "tent");
  assert.ok(raw.entries.every((e: { raw: string }) => e.raw.startsWith("42443031") && e.raw.endsWith("0d0a")));

  const next = await fixture("Second", "Transit", [unload("Cyan", 36)], "Supplement");
  const diff = call(0, "diff", ...args, "--revised", "Gate=" + before, "--revised", "Lorry=" + moved,
    "--revised", "Desk=" + picked, "--revised", "Supplement=" + next);
  assert.deepEqual(diff.moved[0].to.location, { kind: "tent", id: "TentEast", run: "RouteEast" });
  assert.deepEqual(diff.changedReports, ["Supplement"]);
  assert.equal(diff.remainingDelta, 0);

  const tape = await readFile(moved);
  await writeFile(moved, tape.subarray(0, -1));
  const invalid = call(0, "replay", ...args, "--width", "2");
  assert.equal(invalid.result.ready, false);
  assert.equal(invalid.result.active.find((box: { id: string }) => box.id === "Blue").location.kind, "origin");
  assert.equal(invalid.problems[0].faults[0].code, "incomplete");
  assert.match(call(2, "issue", ...args, "--out", join(root, "invalid.json")).error, /all teams/);
  assert.deepEqual(call(3, "verify", ...args, "--signed", proof).differences, ["sources_not_ready"]);
  console.log("任意分块、存包装运、错交拦截、正确领取、库存差异与原件复算通过");
} finally {
  await rm(root, { recursive: true, force: true });
}
