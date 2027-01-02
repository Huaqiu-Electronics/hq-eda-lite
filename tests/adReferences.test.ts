import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import fs from "node:fs";
import { alignAltiumPadCenters, auToMmFlash } from "../src/altium/util";
import { loadAltiumBoard } from "../src/altium/scan";
import { emptyAltiumBoard } from "../src/altium/types";
import { applyPhysicalDesignators } from "../src/altium/textUtil";
import { readComponentFootprint } from "../src/board/componentFootprint";
import { BoardEdit } from "../src/board/boardEdit";
import { boardToCloud, projectToBoardItems } from "../src/scene/fromProject";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { matchLegacyReferences } from "../src/altium/legacyPreview";

// Duplicate logical names, swapped instance names and conflicting text belong to different cases.
function sample() {
  const board = emptyAltiumBoard();
  board.comps = ["D1","D1","U1","U2","R3","R4"].map((refdes,xMm) => ({
    refdes, xMm, yMm:0, onBottom:false, angleDeg:0, nameOn:false, commentOn:false,
    pattern:"SMD", libRef:"", sourceDesc:"", fpDesc:"",
  }));
  board.texts = ["D5","D6","U2","U1",".Designator","R8"].map((text,compIndex) => ({
    text, compIndex, isDesignator:true, isComment:false,
  })) as typeof board.texts;
  board.texts.push({...board.texts[5], text:"R9"}, {...board.texts[0],compIndex:-1,text:"BAD"});
  return board;
}

test("physical designators apply by component index before special texts, including hidden and swapped labels", () => {
  const board = sample();
  applyPhysicalDesignators(board);
  assert.deepEqual(board.comps.map(c=>c.refdes), ["D5","D6","U2","U1","R3","R4"]);
  // Remove synthetic sparse text records before testing component persistence.
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  board.texts = [];
  pushAltiumToBoard(board,edit);
  assert.deepEqual(edit.rows("component_instance").map(r=>r.instance_name), ["D5","D6","U2","U1","R3","R4"]);
});

test("logical display shares labels but keeps distinct PCB instances", () => {
  const board = sample();
  // Explicit source labels need not be prefixes of the physical identifiers.
  ["D1","D1","*","","X","R0"].forEach((label,i) => { board.comps[i].logicalRefdes = label; });
  board.texts.push({...board.texts[0], isDesignator:false, text:"D5"});
  applyPhysicalDesignators(board, true);
  assert.deepEqual(board.comps.map(c=>c.refdes), ["D5","D6","U2","U1","R3","R4"]);
  // Leave missing or unlinked names, expressions, ambiguous labels and artwork untouched.
  assert.deepEqual(board.texts.map(t=>t.text), ["D1","D1","U2","U1",".Designator","R8","R9","BAD","D5"]);
  // Default display retains both physical strings even when a logical name exists.
  const physical = sample();
  physical.comps[0].logicalRefdes = "D1";
  applyPhysicalDesignators(physical);
  assert.equal(physical.texts[0].text, "D5");
});

// Board persistence must not merge padless artwork with named electrical components.
test("padless AD artwork retains a readable zero-pin footprint after reloading", () => {
  const source = sample();
  source.comps = [{ ...source.comps[0], refdes: "LOGO1", pattern: "BoardLogo" }];
  source.texts = [];
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(source, edit);
  const saved = new BoardEdit(edit.serialize());
  const part = saved.rows("component_instance")[0];
  const footprint = readComponentFootprint(saved, part.id, "test");
  assert.equal(footprint.component.package, "BoardLogo");
  assert.deepEqual(footprint.pins, []);
  assert.deepEqual(footprint.padstacks, []);
});

// Old scenes may use source names, so placement and connectivity must disambiguate them.
test("legacy mapping requires exact component placement, pin nets and unambiguous physical refs", () => {
  const board = sample();
  board.comps.length=2;
  board.texts.length=2;
  board.pads = [{compIndex:0, xMm:1,yMm:2,name:"1",netName:"VBAT"}] as typeof board.pads;
  applyPhysicalDesignators(board);
  const scene = {components: [0,1].map(i=>({id:String(i),refdes:"D1",package:"SMD",x:i,y:0,mirrored:false,angle:0,placed:true})),
    pads:[{root_id:"0",pin_num:"1",x:1,y:2,net:"VBAT"}]} as ReturnType<typeof boardToCloud>;
  assert.deepEqual(matchLegacyReferences(scene,board),["D5","D6"]);
  scene.components[0].x=5;
  assert.equal(matchLegacyReferences(scene,board),undefined);
  scene.components[0].x=0;
  scene.pads[0].net="GND";
  assert.equal(matchLegacyReferences(scene,board),undefined);
  scene.pads[0].net="VBAT";
  board.comps[1].refdes="D5";
  assert.equal(matchLegacyReferences(scene,board),undefined);
});

test("legacy references accept pre-alignment pad centers but reject unrelated shifts", () => {
  const board = sample();
  board.comps.length = 2;
  board.texts.length = 2;
  applyPhysicalDesignators(board);
  const xMm = auToMmFlash(1_000_001);
  board.pads = [{ compIndex: 0, xMm, yMm: 0, name: "1", netName: "VBAT" }] as typeof board.pads;
  const scene = {
    components: [0, 1].map(i => ({ id: String(i), refdes: "D1", package: "SMD", x: i, y: 0,
      mirrored: false, angle: 0, placed: true })),
    pads: [{ root_id: "0", pin_num: "1", x: Math.round(xMm * 1e6) / 1e6, y: 0, net: "VBAT" }],
  } as ReturnType<typeof boardToCloud>;
  alignAltiumPadCenters(board.pads, { xAu: 0, yAu: 0, xMm: 0, yMm: 0 });
  assert.ok(Math.abs(scene.pads[0].x - board.pads[0].xMm) > 1e-6);
  assert.deepEqual(matchLegacyReferences(scene, board), ["D5", "D6"]);
  scene.pads[0].x = board.pads[0].xMm;
  assert.deepEqual(matchLegacyReferences(scene, board), ["D5", "D6"]);
  scene.pads[0].x += 0.1;
  assert.equal(matchLegacyReferences(scene, board), undefined);
});

test("AD project and old HQPCBX resolve physical refs directly on every scene pad", {skip:!process.env.AD_SAMPLE}, async () => {
  const base = path.join(process.env.AD_SAMPLE!, "Bluetooth_Sentinel");
  const board = loadAltiumBoard(base+".PcbDoc");
  const physical = new Map(board.texts.filter(t=>t.isDesignator).map(t=>[t.compIndex,t.text]));
  const edit=new BoardEdit(buildEmptyHqpcbx(board.copperCount));
  pushAltiumToBoard(board,edit);
  const { legacyPreviewText }=await import("../src/altium/legacyPreview");
  const file=base+".hqpcbx";
  const legacy=legacyPreviewText(fs.readFileSync(file,"utf8"),base+".PcbDoc");
  assert.ok(legacy);
  for (const project of [edit,new BoardEdit(legacy)]) {
    const scene=boardToCloud(projectToBoardItems(project));
    const labels=new Map(scene.components.map((c,i)=>[c.id,physical.get(i)]));
    assert.equal(labels.size,73);
    assert.equal(scene.pads.length,224);
    for(const part of scene.components) assert.equal(part.refdes,labels.get(part.id));
    for(const pad of scene.pads) assert.equal(pad.refdes,labels.get(pad.root_id));
  }
});
