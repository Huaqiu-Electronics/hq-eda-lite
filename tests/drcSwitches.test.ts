import assert from "node:assert/strict";
import test from "node:test";
import { ruleIds, rulesFromSettings } from "../src/service/drc/drcCatalog";
import {
  DrcSettingsService,
  IMPLEMENTED,
  Names,
  cloneSettings,
  deserialize,
  initDefault,
  parseBool,
  ruleOn,
  saveRuleJson,
  serialize,
  subRuleOn,
} from "../src/service/drc/DrcSettingsService";

type SwitchSpec =
  | { id: string; parent: string; child?: undefined }
  | { id: string; parent: string; child: string };

const SWITCH_SPECS: SwitchSpec[] = [
  { id: "differentNet", parent: Names.DiffNet },
  { id: "sameNet", parent: Names.SameNet },
  { id: "unconnectedNet", parent: Names.UnconNet },
  { id: "singleNodeNet", parent: Names.SingleNodeNet },
  { id: "isolatedCopper", parent: Names.IsoCopper },
  { id: "componentArea", parent: Names.ComArea },
  { id: "componentHeight", parent: Names.ComHeight },
  { id: "componentKeepout", parent: Names.ComKeepout },
  { id: "componentKeepin", parent: Names.ComKeepin },
  { id: "componentBoard", parent: Names.ComBoard },
  { id: "componentAngle", parent: Names.ComAngle },
  { id: "routeKeepin", parent: Names.RouteKeepin },
  { id: "routeKeepout", parent: Names.RouteKeepout },
  { id: "boardOutline", parent: Names.BoardOutline },
  { id: "cutout", parent: Names.BoardCutout },
  { id: "cavity", parent: Names.Cavity },
  { id: "hole", parent: Names.Hole },
  { id: "trackWidth", parent: Names.TrackWidth },
  { id: "trackLength", parent: Names.TrackLength },
  { id: "antenna", parent: Names.Antenna },
  { id: "padstack", parent: Names.PadPad },
  { id: "viaOnSmdPin", parent: Names.ViaOnPin },
  { id: "missingRefDes", parent: Names.Silksceen, child: Names.SilkMiss },
  { id: "refDesCrossing", parent: Names.Silksceen, child: Names.SilkCross },
  { id: "silkscreenSilkscreen", parent: Names.Silksceen, child: Names.SilkSilk },
  { id: "missingSolder", parent: Names.Solder, child: Names.SolderMiss },
  { id: "solderSolder", parent: Names.Solder, child: Names.SolderSolder },
  { id: "solderSilkscreen", parent: Names.Solder, child: Names.SolderSilk },
  { id: "solderAnnularRing", parent: Names.Solder, child: Names.SolderAnnular },
  { id: "missingPaste", parent: Names.Paste, child: Names.PasteMiss },
  { id: "pastePaste", parent: Names.Paste, child: Names.PastePaste },
  { id: "pasteSilkscreen", parent: Names.Paste, child: Names.PasteSilk },
  { id: "pasteAnnularRing", parent: Names.Paste, child: Names.PasteAnnular },
];

function allOffSettings() {
  const s = initDefault();
  for (const grp of [s.m_vecConductorsInfos, s.m_vecNonConductorsInfos]) {
    for (const item of grp) {
      item.bEnable = false;
      for (const sub of item.vecSubInfos || []) sub.strValue = "false";
    }
  }
  return s;
}

function allOnSettings() {
  const s = initDefault();
  for (const grp of [s.m_vecConductorsInfos, s.m_vecNonConductorsInfos]) {
    for (const item of grp) {
      item.bEnable = true;
      for (const sub of item.vecSubInfos || []) sub.strValue = "true";
    }
  }
  return s;
}

function setSwitch(settings: any, parentName: string, enabled: boolean, childName?: string) {
  let matched = 0;
  for (const grp of [settings.m_vecConductorsInfos, settings.m_vecNonConductorsInfos]) {
    for (const item of grp) {
      if (item.strName !== parentName) continue;
      matched++;
      item.bEnable = enabled;
      if (childName !== undefined) {
        for (const sub of item.vecSubInfos || []) {
          if (sub.strName === childName) sub.strValue = enabled ? "true" : "false";
        }
      }
    }
  }
  assert.ok(matched > 0, `未找到规则开关: ${parentName}`);
}

function sorted(list: string[]): string[] {
  return [...list].sort();
}

test("1. 默认设置与 IMPLEMENTED：仅 differentNet 默认开启，新增三项默认关闭", () => {
  assert.equal(ruleIds.length, 33);
  assert.equal(SWITCH_SPECS.length, 33);
  assert.deepEqual(sorted(SWITCH_SPECS.map((x) => x.id)), sorted(ruleIds));

  const defaults = initDefault();
  assert.deepEqual(rulesFromSettings(defaults), ["differentNet"]);

  assert.equal(ruleOn(defaults, Names.BoardOutline), false);
  assert.equal(ruleOn(defaults, Names.ComAngle), false);
  assert.equal(ruleOn(defaults, Names.Silksceen), false);
  assert.equal(subRuleOn(defaults, Names.Silksceen, Names.SilkSilk), false);

  assert.ok(IMPLEMENTED.has(Names.BoardOutline));
  assert.ok(IMPLEMENTED.has(Names.ComAngle));
  assert.ok(IMPLEMENTED.has(Names.SilkSilk));

  const silkParent = defaults.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
  assert.ok(silkParent);
  assert.deepEqual(
    silkParent.vecSubInfos.map((s: any) => s.strName),
    [Names.SilkMiss, Names.SilkCross, Names.SilkSilk],
  );
  assert.ok(silkParent.vecSubInfos.every((s: any) => s.type === "bool" && s.strValue === "false"));
});

test("2. 33 项全关与全开：精确覆盖全部统一规则 ID，无缺失与重复", () => {
  assert.deepEqual(rulesFromSettings(allOffSettings()), []);

  const enabled = rulesFromSettings(allOnSettings());
  assert.equal(enabled.length, 33);
  assert.equal(new Set(enabled).size, 33);
  assert.deepEqual(sorted(enabled), sorted(ruleIds));
});

test("3. 按项开关：全部 33 项均可独立显式开启且仅命中目标规则", () => {
  for (const spec of SWITCH_SPECS) {
    const s = allOffSettings();
    setSwitch(s, spec.parent, true, spec.child);
    assert.deepEqual(
      rulesFromSettings(s),
      [spec.id],
      `独立开启 ${spec.id} (${spec.parent}${spec.child ? " -> " + spec.child : ""}) 映射异常`,
    );

    const saved = saveRuleJson(s);
    assert.equal(saved.ok, true);
    if (!saved.ok) continue;
    assert.deepEqual(rulesFromSettings(saved.settings), [spec.id]);
  }
});

test("4. 父子开关与双组或逻辑：父项关闭优先于子项开启", () => {
  const parentGroups: Array<{ parent: string; children: Array<{ name: string; id: string }> }> = [
    {
      parent: Names.Silksceen,
      children: [
        { name: Names.SilkMiss, id: "missingRefDes" },
        { name: Names.SilkCross, id: "refDesCrossing" },
        { name: Names.SilkSilk, id: "silkscreenSilkscreen" },
      ],
    },
    {
      parent: Names.Solder,
      children: [
        { name: Names.SolderMiss, id: "missingSolder" },
        { name: Names.SolderSolder, id: "solderSolder" },
        { name: Names.SolderSilk, id: "solderSilkscreen" },
        { name: Names.SolderAnnular, id: "solderAnnularRing" },
      ],
    },
    {
      parent: Names.Paste,
      children: [
        { name: Names.PasteMiss, id: "missingPaste" },
        { name: Names.PastePaste, id: "pastePaste" },
        { name: Names.PasteSilk, id: "pasteSilkscreen" },
        { name: Names.PasteAnnular, id: "pasteAnnularRing" },
      ],
    },
  ];

  for (const group of parentGroups) {
    // 父关 + 子全开 -> 全部关闭
    const parentOff = allOffSettings();
    const p1 = parentOff.m_vecNonConductorsInfos.find((x: any) => x.strName === group.parent);
    p1.bEnable = false;
    for (const sub of p1.vecSubInfos) sub.strValue = "true";
    assert.deepEqual(rulesFromSettings(parentOff), [], `${group.parent} 关闭时子项不得生效`);
    for (const c of group.children) {
      assert.equal(subRuleOn(parentOff, group.parent, c.name), false);
    }

    // 父开 + 子全关 -> 全部关闭
    const childrenOff = allOffSettings();
    const p2 = childrenOff.m_vecNonConductorsInfos.find((x: any) => x.strName === group.parent);
    p2.bEnable = true;
    for (const sub of p2.vecSubInfos) sub.strValue = "false";
    assert.deepEqual(rulesFromSettings(childrenOff), [], `${group.parent} 子项全关时不得生效`);

    // 父开 + 单子开 -> 仅命中该子项
    for (const c of group.children) {
      const single = allOffSettings();
      const p3 = single.m_vecNonConductorsInfos.find((x: any) => x.strName === group.parent);
      p3.bEnable = true;
      for (const sub of p3.vecSubInfos) sub.strValue = sub.strName === c.name ? "true" : "false";
      assert.deepEqual(rulesFromSettings(single), [c.id]);
    }
  }

  // RouteKeepin / RouteKeepout 在导体组与非导体组任意启用即生效
  for (const [name, id] of [
    [Names.RouteKeepin, "routeKeepin"],
    [Names.RouteKeepout, "routeKeepout"],
  ] as const) {
    const condOnly = allOffSettings();
    condOnly.m_vecConductorsInfos.find((x: any) => x.strName === name).bEnable = true;
    assert.deepEqual(rulesFromSettings(condOnly), [id]);

    const nonCondOnly = allOffSettings();
    nonCondOnly.m_vecNonConductorsInfos.find((x: any) => x.strName === name).bEnable = true;
    assert.deepEqual(rulesFromSettings(nonCondOnly), [id]);
  }
});

test("5. 严格布尔解析：false 字符串、0 等假值绝不得被误判为 true", () => {
  const falsyValues: unknown[] = [
    false,
    0,
    "false",
    "FALSE",
    " false ",
    "0",
    " 0 ",
    "",
    "   ",
    null,
    undefined,
    "no",
    "off",
    2,
    -1,
    {},
    [],
  ];
  const truthyValues: unknown[] = [true, 1, "true", "TRUE", " true ", "1", " 1 "];

  for (const v of falsyValues) {
    assert.equal(parseBool(v), false, `parseBool(${JSON.stringify(v)}) 必须为 false`);

    const s = allOffSettings();
    const diff = s.m_vecConductorsInfos.find((x: any) => x.strName === Names.DiffNet);
    const boardOutline = s.m_vecConductorsInfos.find((x: any) => x.strName === Names.BoardOutline);
    const silk = s.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
    diff.bEnable = v;
    boardOutline.bEnable = v;
    silk.bEnable = v;
    for (const sub of silk.vecSubInfos) sub.strValue = "true";

    assert.equal(ruleOn(s, Names.DiffNet), false);
    assert.equal(ruleOn(s, Names.BoardOutline), false);
    assert.equal(ruleOn(s, Names.Silksceen), false);
    assert.equal(subRuleOn(s, Names.Silksceen, Names.SilkSilk), false);
    assert.deepEqual(rulesFromSettings(s), []);

    // 子项假值（父项为 true）
    const s2 = allOffSettings();
    const silk2 = s2.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
    silk2.bEnable = true;
    for (const sub of silk2.vecSubInfos) sub.strValue = v;
    assert.equal(subRuleOn(s2, Names.Silksceen, Names.SilkSilk), false);
    assert.deepEqual(rulesFromSettings(s2), []);

    // 经 saveRuleJson 规范化后仍为 false / "false"
    const saved = saveRuleJson(s2);
    assert.equal(saved.ok, true);
    if (!saved.ok) continue;
    const savedSilk = saved.settings.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
    assert.equal(savedSilk.bEnable, true);
    assert.ok(savedSilk.vecSubInfos.every((sub: any) => sub.strValue === "false"));
    assert.deepEqual(rulesFromSettings(saved.settings), []);

    const savedParent = saveRuleJson(s);
    assert.equal(savedParent.ok, true);
    if (!savedParent.ok) continue;
    assert.deepEqual(rulesFromSettings(savedParent.settings), []);
  }

  for (const v of truthyValues) {
    assert.equal(parseBool(v), true, `parseBool(${JSON.stringify(v)}) 必须为 true`);

    const s = allOffSettings();
    const silk = s.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
    silk.bEnable = v;
    silk.vecSubInfos.find((sub: any) => sub.strName === Names.SilkSilk).strValue = v;
    assert.deepEqual(rulesFromSettings(s), ["silkscreenSilkscreen"]);

    const saved = saveRuleJson(s);
    assert.equal(saved.ok, true);
    if (!saved.ok) continue;
    const savedSilk = saved.settings.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
    assert.equal(savedSilk.bEnable, true);
    assert.equal(savedSilk.vecSubInfos.find((sub: any) => sub.strName === Names.SilkSilk).strValue, "true");
    assert.deepEqual(rulesFromSettings(saved.settings), ["silkscreenSilkscreen"]);
  }
});

test("6. 旧版配置兼容：缺新开关不误开，旧导体组 Hole/PadPad 与跨组 BoardOutline/ComAngle 兼容迁移", () => {
  const legacy = {
    m_nHighLevel: 15,
    m_nMediumLevel: 8,
    m_nLowLevel: 1,
    m_vecConductorsInfos: [
      { strName: Names.DiffNet, bEnable: true, vecSubInfos: [] },
      { strName: Names.Hole, bEnable: true, vecSubInfos: [] },
      { strName: Names.PadPad, bEnable: true, vecSubInfos: [] },
    ],
    m_vecNonConductorsInfos: [
      {
        strName: Names.Silksceen,
        bEnable: true,
        vecSubInfos: [
          { strName: Names.SilkMiss, type: "bool", strValue: "true" },
          { strName: Names.SilkCross, type: "bool", strValue: "false" },
          // 旧版无 Silkscreen-Silkscreen 子项
        ],
      },
      // 旧版无 Board outline / Component angle
    ],
  };

  assert.deepEqual(
    sorted(rulesFromSettings(legacy)),
    sorted(["differentNet", "hole", "padstack", "missingRefDes"]),
  );

  const saved = saveRuleJson(legacy);
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.deepEqual(
    sorted(rulesFromSettings(saved.settings)),
    sorted(["differentNet", "hole", "padstack", "missingRefDes"]),
  );
  assert.equal(ruleOn(saved.settings, Names.BoardOutline), false);
  assert.equal(ruleOn(saved.settings, Names.ComAngle), false);
  assert.equal(subRuleOn(saved.settings, Names.Silksceen, Names.SilkSilk), false);
  assert.equal(saved.settings.m_nHighLevel, 15);
  assert.equal(saved.settings.m_nMediumLevel, 8);
  assert.equal(saved.settings.m_nLowLevel, 1);

  // Hole / PadPad 被规范化到非导体组
  assert.equal(
    saved.settings.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Hole)?.bEnable,
    true,
  );
  assert.equal(
    saved.settings.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.PadPad)?.bEnable,
    true,
  );

  // BoardOutline / ComAngle 若放在非导体组也能迁移，且规范组优先
  const crossGroup = {
    m_vecConductorsInfos: [{ strName: Names.BoardOutline, bEnable: false, vecSubInfos: [] }],
    m_vecNonConductorsInfos: [
      { strName: Names.BoardOutline, bEnable: true, vecSubInfos: [] },
      { strName: Names.ComAngle, bEnable: true, vecSubInfos: [] },
    ],
  };
  const savedCross = saveRuleJson(crossGroup);
  assert.equal(savedCross.ok, true);
  if (!savedCross.ok) return;
  // 规范导体组显式为 false，优先于非导体组回退值
  assert.equal(ruleOn(savedCross.settings, Names.BoardOutline), false);
  // 仅非导体组出现 ComAngle 时兼容迁入导体组；未提交项沿用默认（differentNet 默认开启）
  assert.equal(ruleOn(savedCross.settings, Names.ComAngle), true);
  assert.deepEqual(sorted(rulesFromSettings(savedCross.settings)), sorted(["differentNet", "componentAngle"]));
});

test("7. 设置读写一致性：DrcSettingsService 多轮序列化/反序列化、重置与非法输入拒收", () => {
  const svc = new DrcSettingsService();
  assert.deepEqual(rulesFromSettings(svc.toJSON()), ["differentNet"]);

  const states = [
    allOnSettings(),
    allOffSettings(),
    (() => {
      const s = allOffSettings();
      setSwitch(s, Names.BoardOutline, true);
      setSwitch(s, Names.ComAngle, true);
      const silk = s.m_vecNonConductorsInfos.find((x: any) => x.strName === Names.Silksceen);
      silk.bEnable = false;
      for (const sub of silk.vecSubInfos) sub.strValue = "true";
      s.m_nHighLevel = 20;
      s.m_nMediumLevel = 7;
      s.m_nLowLevel = 2;
      return s;
    })(),
  ];

  for (const state of states) {
    const jsonText = serialize(state);
    const parsed = deserialize(jsonText);
    assert.ok(parsed);
    const res = svc.saveRuleJson(jsonText);
    assert.equal(res.ok, true);
    const snapshot = svc.toJSON();
    assert.deepEqual(snapshot, cloneSettings(state));
    assert.deepEqual(sorted(rulesFromSettings(snapshot)), sorted(rulesFromSettings(parsed)));

    // 再次往返读写完全一致
    const text2 = serialize(snapshot);
    assert.equal(text2, jsonText);
  }

  // 非法输入不得覆盖当前有效状态
  const before = svc.toJSON();
  for (const bad of ["", "not-json", "[]", [], null, undefined, 42]) {
    assert.equal(svc.saveRuleJson(bad as any).ok, false);
    assert.deepEqual(svc.toJSON(), before);
  }
  assert.equal(deserialize("[]"), null);
  assert.equal(deserialize("null"), null);
  assert.equal(deserialize("{bad"), null);

  // resetToDefault 恢复默认（仅 differentNet 开启）
  svc.resetToDefault();
  assert.deepEqual(svc.toJSON(), initDefault());
  assert.deepEqual(rulesFromSettings(svc.toJSON()), ["differentNet"]);
});
