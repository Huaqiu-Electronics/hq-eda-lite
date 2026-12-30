/**
 * 服务层导出。JS 实现对齐 V5 C++（Constraints / DesignRule / Object / ObjectRule / Drc）。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const constraints = require("./ConstraintsService");
const designRule = require("./DesignRuleService");
const objectSvc = require("./ObjectService");
const objectRule = require("./ObjectRuleService");
const drcDiff = require("./drc/DrcDiffCheck");
const drcIso = require("./drc/DrcIsoCheck");
const drcArea = require("./drc/DrcAreaCheck");
const drcHole = require("./drc/DrcHoleCheck");
const drcBoard = require("./drc/DrcBoardCheck");
const drcRunner = require("./drc/DrcRunner");
const drcSettings = require("./drc/DrcSettingsService");
const drcArc = require("./drc/arcDistance");
const drcAd = require("./drc/adSpacing");

export const ConstraintsService = constraints.ConstraintsService;
export const GlobalKeyType = constraints.GlobalKeyType;
export const TABLES = constraints.TABLES;
export const NetMemberText = constraints.NetMemberText;

export const DesignRuleService = designRule.DesignRuleService;
export const DesignRuleObjectType = designRule.DesignRuleObjectType;
export const DESIGNRULE_INVALID_VALUE = designRule.DESIGNRULE_INVALID_VALUE;

export const ObjectService = objectSvc.ObjectService;
export const ObjectNodeTableId = objectSvc.ObjectNodeTableId;
export const objectId2Kind = objectSvc.objectId2Kind;
export const copperRegionsSql = objectSvc.copperRegionsSql;

export const ObjectRuleService = objectRule.ObjectRuleService;
export const SpaceRuleType = objectRule.SpaceRuleType;

/** DRC：异网络导体间距（Different net clearance）。 */
export const runDrcDiffNet = drcDiff.runDrcDiffNet;
/** DRC：同网络未连接导体间距（Same net clearance）。 */
export const runDrcSameNet = drcDiff.runDrcSameNet;
/** DRC：孤铜（Isolated copper）。 */
export const runDrcIsoCopper = drcIso.runDrcIsoCopper;
/** DRC：Route keepout。 */
export const runDrcRouteKeepout = drcArea.runDrcRouteKeepout;
/** DRC：Route keepin。 */
export const runDrcRouteKeepin = drcArea.runDrcRouteKeepin;
/** DRC：钻孔与铜皮间距（Hole）。 */
export const runDrcHole = drcHole.runDrcHole;
/** DRC：Board cutout。 */
export const runDrcBoardCutout = drcBoard.runDrcBoardCutout;
/** DRC：Cavity。 */
export const runDrcCavity = drcBoard.runDrcCavity;
/** DRC：按 Settings 启用项聚合执行。 */
export const runDrcAll = drcRunner.runDrcAll;
/** DRC：统一 33 规则执行入口（支持 AI 路由 rules/scope/params/catalog）。 */
export const runDrc = drcRunner.runDrc;
/** DRC：全部 33 条规则元数据目录。 */
export const drcCatalog = drcRunner.drcCatalog;
/** DRC：请求校验与规划解析器。 */
export const parseDrc = drcRunner.parseDrc;
/** 几何：圆弧与胶囊/圆弧精确解析净距。 */
export const arcDistance = drcArc.arcDistance;
/** AD 间距规则作用域编译器。 */
export const compileAdSpacing = drcAd.compileSpacing;

export const DrcSettingsService = drcSettings.DrcSettingsService;
export const DrcSettingsNames = drcSettings.Names;
export const initDrcSettingsDefault = drcSettings.initDefault;
export const saveDrcRuleJson = drcSettings.saveRuleJson;
export const checksFromDrcSettings = drcSettings.checksFromSettings;
