import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { original, readReport, writeNew } from "../src/reports/snapshot.js";
import { base, policy, shifts } from "./data.js";

test("read back exact evidence at the right source and reject altered or short original", async () => {
  const root = await mkdtemp(join(tmpdir(), "luggage-position-"));
  try {
    const first = shifts()[0];
    const path = join(root, "archive");
    await writeFile(path, first.bytes);
    const ref = base()[0].rows[0].evidence;
    const entries = [{ input: "Gate", path }];
    const raw = await original(ref, entries);
    assert.deepEqual(raw, first.bytes.subarray(ref.lower, ref.upper));
    assert.equal(raw.subarray(0, 4).toString("ascii"), "BD01");
    await assert.rejects(original({ ...ref, lower: -1 }, entries), /invalid evidence/);
    await assert.rejects(original(ref, []), /invalid evidence/);
    const distorted = Buffer.from(first.bytes);
    distorted[ref.lower + 6] ^= 2;
    await writeFile(path, distorted);
    await assert.rejects(original(ref, entries), /bytes differ/);
    await writeFile(path, distorted.subarray(0, ref.upper - 1));
    await assert.rejects(original(ref, entries), /incomplete/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("snapshot publishing is atomic and no edit can overwrite a handed-off file", async () => {
  const root = await mkdtemp(join(tmpdir(), "luggage-publish-"));
  try {
    const path = join(root, "signed");
    const result = await Promise.allSettled([writeNew(path, "first"), writeNew(path, "second")]);
    assert.equal(result.filter(value => value.status === "fulfilled").length, 1);
    const data = await readFile(path, "utf8");
    assert.equal(data, result[0].status === "fulfilled" ? "first" : "second");
    await assert.rejects(writeNew(path, "replace"), /EEXIST/);
    await assert.rejects(writeNew(join(root, "folder", "file"), "missing"), /ENOENT/);
    assert.equal(await readFile(path, "utf8"), data);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reject invalid file count or split width before opening inputs", async () => {
  const input = { input: "Test", path: "absent" };
  await assert.rejects(readReport(policy, [], 1), /distinct/);
  await assert.rejects(readReport(policy, [input, input], 3), /distinct/);
  await assert.rejects(readReport(policy, [input], 0), /invalid read width/);
  await assert.rejects(readReport(policy, [input], 1024 * 1024 + 1), /invalid read width/);
});
