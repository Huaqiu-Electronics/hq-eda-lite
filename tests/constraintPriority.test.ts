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
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { createSolidCopper } from "../src/service/copper/create";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperSource } from "../src/service/copper/source";

/** 在同一份规则矩阵中同时配置 Track–Track 和 Track–Copper，便于验证两类对象对的独立选择。 */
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
  // 夹具里的两条实体都是走线，单独断言纯走线规则没有受到铜区取严的影响。
  function check(name: string, mm: number, trackMm = mm) {
    // 交换铜区所在网络，并反转对象参数，确保取严与扫描线访问顺序无关。
    for (const [a, b] of [[1, 2], [2, 1]]) {
      const gap = spacingResolver(db, a, 0)(DesignRuleObjectType.eTrack, b, "走线");
      assert.equal(gap.ruleName, name);
      assert.equal(gap.baseClearanceDbu, dbu(mm));
      const resolved = rules.getRuleSpaceOfConductors(DesignRuleObjectType.eCopper, a, 0, DesignRuleObjectType.eTrack, b, 0);
      assert.deepEqual(resolved, { ruleName: name, space: mm });
      assert.deepEqual(rules.getRuleSpaceOfConductors(DesignRuleObjectType.eTrack, b, 0,
        DesignRuleObjectType.eCopper, a, 0), resolved);
    }
    assert.equal(runDrcDiffNet(db).rows[0]?.ruleValue, trackMm.toFixed(4));
  }
  return { db, check };
}

test("铜相关间距保留双方下限及类间、组规则，纯走线维持原优先级", t => {
  const { db, check } = fixture(t);
  check("Base", 0.2);
  db.exec(`INSERT INTO constraint_net_class(name,diffnetspace) VALUES('CA','Class'),('CB','');
    UPDATE constraint_net SET netclass=CASE id WHEN 1 THEN 'CA' ELSE 'CB' END WHERE id IN (1,2);`);
  check("Class", 0.4);
  db.exec(`INSERT INTO constraint_net_group(name,diffnetspace) VALUES('G','Group');
    UPDATE constraint_net SET netgroup='G',diffnetspace='Default' WHERE id=2;`);
  check("Class", 0.4, 0.31);
  db.exec("UPDATE constraint_net SET diffnetspace='Net' WHERE id=1");
  check("Group", 0.31, 0.25);
  db.exec("UPDATE constraint_net SET diffnetspace='Group' WHERE id=2");
  check("Group", 0.31);
  db.exec("INSERT INTO constraint_net_class_class(netclass1,netclass2,value) VALUES('CA','CB','Matrix')");
  check("Group", 0.31, 0.22);
  // 类间矩阵更严时仍须生效，铜区显式间距仍独立于工程矩阵。
  db.exec("UPDATE designrule_space SET space=0.5 WHERE rulename='Matrix'");
  check("Matrix", 0.5);
  assert.equal(spacingResolver(db, 1, 0, dbu(0.12))(1, 2, "走线").clearanceDbu, dbu(0.12));
});

test("网络 0.25 mm 遇另一侧网类 0.40 mm，反向存储的铜格也取 0.40 mm", t => {
  const { db, check } = fixture(t);
  db.exec(`UPDATE constraint_net SET diffnetspace='Net' WHERE id=1;
    INSERT INTO constraint_net_class(name,diffnetspace) VALUES('Power','Class');
    UPDATE constraint_net SET netclass='Power' WHERE id=2;
    UPDATE designrule_space SET object1=2, object2=1 WHERE rulename='Class' AND object2=2;`);
  check("Class", 0.4, 0.25);
  // 网络自身显式绑定后，其网类不再参与继承。
  db.exec("UPDATE constraint_net SET diffnetspace='Base' WHERE id=2");
  check("Net", 0.25);
});

test("网类约束变严时 DRC 检出旧铜面，重铺后实际净距满足双方规则", async t => {
  await ClipperRuntime.load();
  const { db } = fixture(t);
  // 一根 0.2 mm 的异网走线纵穿铜区，隔离走线对走线的 DRC 影响。
  db.exec(`INSERT INTO layer(id,layer_id,is_conductor) VALUES(1,0,1);
    DELETE FROM trace_segment WHERE id=1;
    UPDATE trace_segment SET x1_mm=5000000,x2_mm=5000000,y1_mm=-1000000,y2_mm=11000000,width_mm=200000 WHERE id=2;
    UPDATE constraint_net SET diffnetspace='Net' WHERE id=1;`);
  const { pourId } = createSolidCopper(db, { layer: 0, netId: "1",
    outline: [{x:0,y:0}, {x:10,y:0}, {x:10,y:10}, {x:0,y:10}] });
  // 只量持久化 ACTUAL，扣除半线宽 100000 DBU，允许 0.01 mm 以内的构造余量。
  function assertGap(min: number) {
    const { curves } = new CopperSource().read(db, pourId, "ACTUAL");
    const gap = Math.min(...curves.flatMap(c => c.outer.map(e => Math.abs(e.a.x - 5000000)))) - 100000;
    assert.ok(gap >= min && gap < min + 10000);
  }
  assertGap(250000);
  db.exec(`INSERT INTO constraint_net_class(name,diffnetspace) VALUES('Power','Class');
    UPDATE constraint_net SET netclass='Power' WHERE id=2;`);
  // 仅约束发生变化，DRC 必须按 0.40 mm 复查原有的 0.25 mm 铜面。
  assert.ok(runDrcDiffNet(db).rows.some(row => row.ruleValue === "0.4000"));
  new CopperBatch().run(db, [pourId]);
  assertGap(400000);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("差分对与普通网络、电源地、另一差分对的矩阵选择与参数顺序无关", t => {
  const { db, check } = fixture(t);
  db.exec(`INSERT INTO constraint_diff_pair(name,member,diffnetspace) VALUES('P','1 3','Pair'),('Q','2 4','');
    UPDATE constraint_net SET diffpair='P',diffnetspace='Net' WHERE id IN (1,3);`);
  check("Pair", 0.33);
  // 差分对规则不能降低对端更严格的铜间距。
  db.exec("UPDATE constraint_net SET diffnetspace='Class' WHERE id=2");
  check("Class", 0.4);
  db.exec("UPDATE constraint_net SET diffnetspace='' WHERE id=2");
  // 清除差分对直接绑定，才能验证不同对端类型的工程缺省矩阵。
  db.exec("UPDATE constraint_diff_pair SET diffnetspace='-' WHERE name='P'");
  check("PairSignal", 0.28);
  // 故意增大单线默认间距，确保它不会覆盖电源地和差分对之间的专用值。
  db.exec("UPDATE designrule_space SET space=0.8 WHERE rulename='PairSignal'");
  db.exec("UPDATE constraint_net SET type='Power' WHERE id=2");
  check("PairPower", 0.39);
  db.exec("UPDATE constraint_net SET type='GND' WHERE id=2");
  check("PairPower", 0.39);
  db.exec("UPDATE constraint_net SET diffpair='Q' WHERE id IN (2,4)");
  check("PairPair", 0.36);
});

test("异网铺铜按层和对象类型缓存，保留零值，未命中时与 DRC 一致", t => {
  const { db } = fixture(t);
  db.exec("UPDATE designrule_space SET space=0 WHERE object2=2 AND rulename='Base'");
  const gap = spacingResolver(db, 1, 0);
  assert.equal(gap(DesignRuleObjectType.eTrack, 2, "走线").clearanceDbu, 0);
  assert.equal(gap(DesignRuleObjectType.eThroughVia, 2, "过孔").clearanceDbu, dbu(0.2));
  assert.equal(spacingResolver(db, 1, 1)(DesignRuleObjectType.eTrack, 2, "走线").clearanceDbu, dbu(0.2));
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
