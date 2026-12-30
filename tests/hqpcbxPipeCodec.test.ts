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

test("splitPipe: V5 |/ after backslashes is embedded pipe (not Value=/)", () => {
  // 0378 K_65 Value `\\|` → V5 `\\\\|/`；须保持 placed_flag，勿拆成 `\\`+`/`。
  const line =
    "2814749767109645|K_65|\\\\|/|LibraryGlobalFootprints:dome-tactile-pad|281474976725465||209100000|-97450000||||1";
  const fields = splitPipe(line, 14);
  assert.equal(fields[1], "K_65");
  assert.equal(fields[2], "\\|");
  assert.equal(fields[3], "LibraryGlobalFootprints:dome-tactile-pad");
  assert.equal(fields[11], "1");
});

test("splitPipe: Value starting with / must stay plain (not |/ escape)", () => {
  // 0378 K_51 Value `/?` → 行内 `|/?|` 与转义同形；decoded 会得到 refdes=`K_51|?`。
  const line =
    "2814749767109641|K_51|/?|LibraryGlobalFootprints:dome-tactile-pad|281474976725453||183600000|-113650000||||1";
  const fields = splitPipe(line, 14);
  assert.equal(fields[1], "K_51");
  assert.equal(fields[2], "/?");
  assert.equal(fields[3], "LibraryGlobalFootprints:dome-tactile-pad");
  assert.equal(fields[11], "1");
});

test("splitPipe: runtime column types must keep Value=/ (0378 K_51)", () => {
  // loadProject 传入列类型；旧逻辑两套都亲和合法时一律 decoded → placed_flag 错位。
  const types = [
    "INTEGER",
    "TEXT",
    "TEXT",
    "TEXT",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "REAL",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "TEXT",
  ];
  const line =
    "2814749767106593|K_51|/?|LibraryGlobalFootprints:dome-tactile-pad|281474976710689||183600000|-113650000|0|||1||";
  const fields = splitPipe(line, types);
  assert.equal(fields[1], "K_51");
  assert.equal(fields[2], "/?");
  assert.equal(fields[11], "1");
  const sw =
    "2814749767121147|SW56|/|6502 Parts:SW_Cherry_MX_1.00u_PCB|281474976745003||336852500|-282070000||||1";
  const swFields = splitPipe(sw, types);
  assert.equal(swFields[1], "SW56");
  assert.equal(swFields[2], "/");
  assert.equal(swFields[11], "1");
});

test("splitPipe: Value with embedded pipes uses column affinity (0572 J8)", () => {
  // V5 写出 `5v|GND|Do` → `5v|/GND|/Do`；plain 恰为 14 列但 symbol_def_id=/Do 非整数。
  // 仅比列数会误选 plain → placed_flag 空 → 跳过焊盘闪；亲和打分须选 decoded。
  const line =
    "2814749767110593|J8|5v|/GND|/Do|Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical|281474976790599|10414574138376209|72040000|-113000000|90|||1";
  const types = [
    "INTEGER",
    "TEXT",
    "TEXT",
    "TEXT",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "REAL",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "INTEGER",
    "TEXT",
  ];
  const fields = splitPipe(line, types);
  assert.equal(fields[1], "J8");
  assert.equal(fields[2], "5v|GND|Do");
  assert.equal(fields[3], "Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical");
  assert.equal(fields[6], "72040000");
  assert.equal(fields[7], "-113000000");
  assert.equal(fields[11], "1");
});

test("splitPipe preserves BLOB markers next to escaped pipes, backslashes, newlines and empty fields", () => {
  const base64 = "AQ/+".repeat(65536);
  const fields = splitPipe("1|a\\|b\\\\c\\nZ|\\b" + base64 + " |\\\\b" + base64 + " |\\q||x\\");
  assert.deepEqual(fields, ["1", "a|b\\c\nZ", "\\b" + base64 + " ", "\\b" + base64 + " ", "\\q", "", "x\\"]);
});
