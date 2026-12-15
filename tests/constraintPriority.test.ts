import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { dbu } from "../src/board/boardEdit";
import { ConstraintsService, GlobalKeyType } from "../src/service/ConstraintsService";
import { DesignRuleService, DesignRuleObjectType } from "../src/service/DesignRuleService";
import { ObjectRuleService } from "../src/service/ObjectRuleService";
import { spacingResolver } from "../src/service/copper/gapRules";
import { runDrcDiffNet } from "../src/service/drc/DrcDiffCheck";

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(fs.readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
  db.exec(`
    INSERT INTO constraint_net(id,netname) VALUES(1,'A'),(2,'B'),(3,'C'),(4,'D');
    INSERT INTO "global"(id,value) VALUES(17,'Base'),(19,'PairPair'),(20,'PairSignal'),(21,'PairPower');
    INSERT INTO trace_segment(id,layer_id,segment_type,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json) VALUES
      (1,0,1,0,0,2000000,0,100000,'{"netId":1}'),(2,0,1,0,150000,2000000,150000,100000,'{"netId":2}');
  `);
  for (const [rule, mm] of Object.entries({ Base: 0.2, Class: 0.4, Group: 0.31, Net: 0.25,
    Pair: 0.33, Matrix: 0.22, PairPair: 0.36, PairSignal: 0.28, PairPower: 0.39 })) {
    for (const other of [1, 2]) {
      db.prepare("INSERT INTO designrule_space(object1,object2,layer,rulename,space) VALUES(1,?,0,?,?)").run(other, rule, mm);
    }
  }
  const rules = new ObjectRuleService({ db, constraintsService: new ConstraintsService(db),
    designRuleService: new DesignRuleService(db) });
  function check(name: string, mm: number) {
    for (const [a, b] of [[1, 2], [2, 1]]) {
      const gap = spacingResolver(db, a, 0)(DesignRuleObjectType.eTrack, b, "走线");
      assert.equal(gap.ruleName, name);
      assert.equal(gap.baseClearanceDbu, dbu(mm));
      const resolved = rules.getRuleSpaceOfConductors(DesignRuleObjectType.eCopper, a, 0, DesignRuleObjectType.eTrack, b, 0);
      assert.deepEqual(resolved, { ruleName: name, space: mm });
    }
    assert.equal(runDrcDiffNet(db).rows[0]?.ruleValue, mm.toFixed(4));
  }
  return { db, check };
}

test("铺铜与 DRC 对类间、同级取严、显式网络、组、类及默认规则使用相同的优先级", t => {
  const { db, check } = fixture(t);
  check("Base", 0.2);
  db.exec(`INSERT INTO constraint_net_class(name,diffnetspace) VALUES('CA','Class'),('CB','');
    UPDATE constraint_net SET netclass=CASE id WHEN 1 THEN 'CA' ELSE 'CB' END WHERE id IN (1,2);`);
  check("Class", 0.4);
  db.exec(`INSERT INTO constraint_net_group(name,diffnetspace) VALUES('G','Group');
    UPDATE constraint_net SET netgroup='G',diffnetspace='Default' WHERE id=2;`);
  check("Group", 0.31);
  db.exec("UPDATE constraint_net SET diffnetspace='Net' WHERE id=1");
  check("Net", 0.25);
  db.exec("UPDATE constraint_net SET diffnetspace='Group' WHERE id=2");
  check("Group", 0.31);
  db.exec("INSERT INTO constraint_net_class_class(netclass1,netclass2,value) VALUES('CA','CB','Matrix')");
  check("Matrix", 0.22);
  assert.equal(spacingResolver(db, 1, 0, dbu(0.12))(1, 2, "走线").clearanceDbu, dbu(0.12));
});

test("差分对与普通网络、电源地、另一差分对的矩阵选择与参数顺序无关", t => {
  const { db, check } = fixture(t);
  db.exec(`INSERT INTO constraint_diff_pair(name,member,diffnetspace) VALUES('P','1 3','Pair'),('Q','2 4','');
    UPDATE constraint_net SET diffpair='P',diffnetspace='Net' WHERE id IN (1,3);`);
  check("Pair", 0.33);
  db.exec("UPDATE constraint_diff_pair SET diffnetspace='-' WHERE name='P'");
  check("PairSignal", 0.28);
  db.exec("UPDATE constraint_net SET type='Power' WHERE id=2");
  check("PairPower", 0.39);
  db.exec("UPDATE constraint_net SET type='GND' WHERE id=2");
  check("PairPower", 0.39);
  db.exec("UPDATE constraint_net SET diffpair='Q' WHERE id IN (2,4)");
  check("PairPair", 0.36);
});

test("未配置的铜间距不能静默回退到较小值，错误包含规则名和层号", t => {
  const { db } = fixture(t);
  db.exec("UPDATE designrule_space SET space=-1 WHERE rulename='Net' AND object2=2");
  db.exec("UPDATE constraint_net SET diffnetspace='Net' WHERE id=2");
  assert.throws(() => spacingResolver(db, 1, 0)(1, 2, "走线"), /Net 第 1 层/);
  assert.throws(() => spacingResolver(db, 2, 0)(1, 1, "焊盘"), /Net 第 1 层/);
});

test("差分对内走线按绑定、工程默认、旧表顺序选择 Gap，无有效 Gap 回退矩阵", t => {
  const { db, check } = fixture(t);
  const id = GlobalKeyType.eDesignruleDefaultDiffTrackWidth;
  db.exec(`INSERT INTO constraint_diff_pair(name,member,diffnetspace) VALUES('P','1 2','Pair');
    UPDATE constraint_net SET diffpair='P' WHERE id IN (1,2);
    INSERT INTO designrule_diff_track_width(widthrulename,layer,mingap,defaultgap) VALUES
      ('First',0,0.11,0.16),('Chosen',0,0.23,0.29),('Chosen',1,0.4,0.5);`);
  const gap = () => runDrcDiffNet(db).rows[0]?.ruleValue;
  assert.equal(gap(), "0.1100");
  db.prepare("INSERT INTO global(id,value) VALUES(?,'Chosen')").run(id);
  assert.equal(gap(), "0.2300");
  db.exec("UPDATE constraint_diff_pair SET difftrackwidthrule='First'");
  assert.equal(gap(), "0.1100");
  db.exec("UPDATE constraint_diff_pair SET difftrackwidthrule='Default'");
  db.exec("UPDATE designrule_diff_track_width SET mingap=0 WHERE layer=0 AND widthrulename='Chosen'");
  assert.equal(gap(), "0.2900");
  db.exec("UPDATE designrule_diff_track_width SET defaultgap=0 WHERE layer=0 AND widthrulename='Chosen'");
  check("Pair", 0.33);
  db.exec("UPDATE constraint_diff_pair SET difftrackwidthrule='missing'");
  check("Pair", 0.33);
});
