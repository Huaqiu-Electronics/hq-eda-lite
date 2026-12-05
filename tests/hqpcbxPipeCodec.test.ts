import assert from "node:assert/strict";
import test from "node:test";
import { splitPipe } from "../orm/codec/plainText";

test("splitPipe: Value=/ must not be read as V5 |/ escape when column count is known", () => {
  // component_instance: refdes|instance_name=/|package|...|placed_flag
  const line =
    "2814749767121147|SW56|/|6502 Parts:SW_Cherry_MX_1.00u_PCB|281474976745003||336852500|-282070000||||1";
  const fields = splitPipe(line, 14);
  assert.equal(fields[1], "SW56");
  assert.equal(fields[2], "/");
  assert.equal(fields[3], "6502 Parts:SW_Cherry_MX_1.00u_PCB");
  assert.equal(fields[11], "1");
});

test("splitPipe: real embedded pipe still decodes with |/", () => {
  assert.deepEqual(splitPipe("a|ON |/ OFF|c", 3), ["a", "ON | OFF", "c"]);
});
