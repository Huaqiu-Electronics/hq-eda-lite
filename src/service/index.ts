/**
 * 服务层导出。JS 实现对齐 V5 C++（Constraints / DesignRule / Object / ObjectRule）。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const constraints = require("./ConstraintsService");
const designRule = require("./DesignRuleService");
const objectSvc = require("./ObjectService");
const objectRule = require("./ObjectRuleService");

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
