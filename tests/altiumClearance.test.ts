import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard, type AltiumRule } from "../src/altium/types";
import { fillAltiumRuleFromProps } from "../src/altium/ruleScan";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { DesignRuleService, DesignRuleObjectType as Type } from "../src/service/DesignRuleService";
import { createSpacingReads, spacingResolver } from "../src/service/copper/gapRules";

function rule(priority: number, gap: string, scope = "All", extra: Record<string,string> = {}) {
  const result = {} as AltiumRule;
  assert.ok(fillAltiumRuleFromProps(new Map(Object.entries({
    RULEKIND: "Clearance", PRIORITY: String(priority), GAP: gap, SCOPE1EXPRESSION: scope,
    SCOPE2EXPRESSION: "All", ...extra,
  })), result));
  return result;
}

function convert(rules: AltiumRule[]) {
  const src = emptyAltiumBoard();
  src.nets = ["A","B","C"].map((name,index) => ({name,index}));
  src.netClasses = [{name:"DDR", memberNames:["A"]}];
  src.diffPairs = [{name:"DP",netPos:"B",netNeg:"C"}];
  src.rules = rules;
  src.copperCount = 3;
  src.stack.copper = [1,2,32].map((altiumIndex,i) => ({
    altiumIndex, name:["TOP","Inner","BOTTOM"][i]!, isPlane:false, hasCopper:true,
    copperMm:0.035,hasDiel:false,dielMm:0,dielMaterial:"",dielConst:0,dielType:0,
  }));
  const edit = new BoardEdit(buildEmptyHqpcbx(3));
  pushAltiumToBoard(src, edit);
  const {database,detail} = openHqpcbxText(edit.serialize());
  assert.ok(database,detail);
  return database;
}

test("AD clearance is bound on all layers and reaches the copper rule resolver", () => {
  const db = convert([rule(10,"10mil"),rule(20,"12mil"),rule(1,"7mil","All",{NETSCOPE:"SameNetOnly"})]);
  try {
    const ds = new DesignRuleService(db);
    assert.equal(ds.getSpacingDefault(),"RF-0.254");
    assert.equal(ds.getSameSpacing(),"RF-0.1778");
    for (const table of ["constraint_net","constraint_net_class","constraint_diff_pair"]) {
      const rows = db.prepare("SELECT diffnetspace,samenetspace FROM " + table).all();
      assert.ok(rows.length && rows.every(r => r.diffnetspace === "RF-0.254" && r.samenetspace === "RF-0.1778"));
    }
    for (const layer of [0,1,2]) {
      const gap = spacingResolver(db,1,layer)(Type.eThroughVia,2,"via");
      assert.equal(gap.ruleName,"RF-0.254");
      assert.equal(gap.clearanceDbu,254000);
    }
  } finally { db.close(); }
});

test("AD scoped clearance uses priority, physical layer, net class and object overrides", () => {
  const db = convert([
    rule(10,"0.1mm","All",{OBJECTCLEARANCES:"ClearanceObj_Via-ClearanceObj_Poly:78740"}),
    rule(1,"0.31mm","OnLayer('Inner') And (InNetClass('DDR') Or InNetClass('Other'))",
      {SCOPE2EXPRESSION:"IsThruVia Or InPolygon"}),
    rule(2,"0.28mm","OnLayer('Inner')"),
    rule(3,"1mm","WithinRoom('BGA')"),
  ]);
  try {
    const via = (layer: number) => spacingResolver(db,2,layer)(Type.eThroughVia,1,"via").clearanceDbu;
    assert.equal(via(0),200000);
    assert.equal(via(1),310000);
    assert.equal(via(2),200000);
    const ds = new DesignRuleService(db);
    assert.equal(ds.getSpaceOfRuleLayerObjectTypes(ds.getSpacingDefault(),1,2,3),0.28);
    assert.equal(ds.getSpaceOfRuleLayerObjectTypes(ds.getSpacingDefault(),0,2,1),0.1);
  } finally { db.close(); }
});

test("repour spacing reads keep layers distinct and refresh rule cells between batches", () => {
  const db = convert([rule(10, "0.2mm")]);
  try {
    const via = (reads: ReturnType<typeof createSpacingReads>, layer: number, other: number) =>
      spacingResolver(db, 1, layer, undefined, undefined, reads)(Type.eThroughVia, other).clearanceDbu;
    const update = db.prepare("UPDATE designrule_space SET space=? WHERE layer=1 AND rulename='RF-0.2'");
    update.run(0.25);
    const batch = createSpacingReads(db);
    assert.equal(via(batch, 0, 2), 200000);
    assert.equal(via(batch, 1, 2), 250000);
    assert.equal(via(batch, 1, 3), 250000);
    update.run(0.32);
    assert.equal(via(createSpacingReads(db), 1, 2), 320000);
  } finally { db.close(); }
});

test("AD missing clearance retains a complete default matrix", () => {
  const db = convert([]);
  try {
    const gap = spacingResolver(db,1,2)(Type.eThroughVia,2,"via");
    assert.equal(gap.ruleName,"RF-0.2");
    assert.equal(gap.clearanceDbu,200000);
  } finally { db.close(); }
});
