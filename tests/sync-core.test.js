import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyFilePair,
  formatConflictName,
  normalizeRelativePath,
  sha256,
  syncCacheKey,
} from "../src/sync-core.js";

test("normalizes separators and rejects traversal paths", () => {
  assert.equal(normalizeRelativePath("\\Saves\\Game.srm"), "Saves/Game.srm");
  assert.throws(() => normalizeRelativePath("../outside.srm"), /non valido/);
  assert.throws(() => normalizeRelativePath("C:\\outside.srm"), /non valido/);
});

test("classifies new, matching, and conflicting save files", async () => {
  const file = new Blob(["save"]);
  const hash = await sha256(file);
  assert.equal(await classifyFilePair(file, null), "upload");
  assert.equal(await classifyFilePair(null, { hash }), "download");
  assert.equal(await classifyFilePair(file, { hash: "different" }), "conflict");
  assert.equal(await classifyFilePair(file, { hash }), "same");
});

test("creates a safe conflict filename while preserving its extension", () => {
  assert.equal(
    formatConflictName("Game/Game.srm", "PC/Office"),
    "Game/Game (conflitto PC-Office).srm",
  );
});

test("keeps save and state hash-cache entries separate for the same relative path", () => {
  assert.notEqual(
    syncCacheKey("saves", "Game\\Slot.srm"),
    syncCacheKey("states", "Game/Slot.srm"),
  );
});
