import assert from "node:assert/strict";
import test from "node:test";
import { duration, either, fit, suggest, table, wrap } from "../src/term.js";

test("durations keep their two largest units and drop a zero second one", () => {
  assert.equal(duration(45_000), "45s");
  assert.equal(duration(12 * 60_000 + 3_000), "12m 3s");
  assert.equal(duration(2 * 3_600_000), "2h");
  assert.equal(duration(30 * 3_600_000 + 5 * 60_000), "30h 5m");
  assert.equal(duration(197 * 3_600_000), "8d 5h");
});

test("suggestions forgive a typo or a swapped pair, and then names containing the word", () => {
  assert.deepEqual(suggest("lst", ["list", "logs", "result"]), ["list"]);
  assert.deepEqual(suggest("--yse", ["--yes", "--older-than"]), ["--yes"]);
  assert.deepEqual(suggest("sta", ["status", "start", "stop"]), ["status", "start"]);
  assert.deepEqual(suggest("zzz", ["list"]), []);
  assert.equal(either(["a", "b", "c"]), "a, b or c");
});

test("in a pipe a table prints every cell whole, and text cuts end in an ellipsis", () => {
  const long = "x".repeat(300);
  assert.equal(table(["run", "name"], [["ab-1", long]]), `run   name\nab-1  ${long}`);
  assert.equal(fit("abcdef", 4), "abc…");
  assert.equal(wrap("one two three four", 26, "  "), "  one two three four");
});
