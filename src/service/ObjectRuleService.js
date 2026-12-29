/**
 * @file ObjectRuleService.js
 * @brief JS 版对象规则门面：对齐 PCB_V5 ObjectRuleService.cpp，组合 Constraints / DesignRule / Object 服务解析导体间距与线宽。
 *
 * 使用方式：
 *   const { ObjectRuleService } = require("./ObjectRuleService");
 *   const svc = new ObjectRuleService({ constraintsService, designRuleService, objectService });
 *   const { ruleName, space } = svc.getRuleSpaceOfConductors(
 *     DesignRuleObjectType.eTrack, net1, layer,
 *     DesignRuleObjectType.eTrack, net2, layer
 *   );
 */

"use strict";

const { DesignRuleObjectType } = require("./DesignRuleService");
// objectId2Kind 在本工程返回表前缀（ObjectNodeTableId），不是 V5 ObjectKind 枚举值。
const { objectId2Kind, ObjectNodeTableId } = require("./ObjectService");

/** @brief 与 V5 ObjectRuleService::SpaceRuleType 一致的数值（优先级比较用数值大小） */
const SpaceRuleType = Object.freeze({
  eNone: 0,
  eDefault: 1,
  eNetClass: 2,
  eNetGroup: 3,
  eNet: 4,
  eDP: 4,
  eClassClass: 5,
});

/**
 * 读取 ObjectService.get*OfId（签名：`(id, sql?) => { ok, row }`）。
 * @param {object} objectService
 * @param {string} method
 * @param {number} id
 * @param {import("node:sqlite").DatabaseSync|null|undefined} sql
 * @returns {Record<string, unknown>|null}
 */
function loadObjectProp(objectService, method, id, sql) {
  if (!objectService || typeof objectService[method] !== "function") return null;
  const ret = objectService[method](id, sql);
  if (ret && typeof ret === "object" && Object.prototype.hasOwnProperty.call(ret, "ok")) {
    return ret.ok && ret.row ? ret.row : null;
  }
  return null;
}

/**
 * @param {unknown} v
 * @returns {number}
 */
function toNum(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "bigint") return Number(v);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {unknown} v
 * @returns {string}
 */
function toStr(v) {
  if (v == null) return "";
  return String(v);
}

function explicitRule(value) {
  const name = toStr(value).trim();
  return name === "-" || name.toLowerCase() === "default" ? "" : name;
}

/**
 * @param {boolean|number|unknown} v
 * @returns {boolean}
 */
function toBool(v) {
  if (v === true || v === 1 || v === "1") return true;
  return false;
}

/**
 * @param {Record<string, unknown>|null|undefined} copper
 * @returns {number}
 */
function copperNetId(copper) {
  if (!copper) return 0;
  if (copper.net_id != null && copper.net_id !== "") return toNum(copper.net_id);
  if (copper.netId != null && copper.netId !== "") return toNum(copper.netId);
  return 0;
}

/**
 * @returns {{ ruleName: string, space: number }}
 */
function emptyRuleSpace() {
  return { ruleName: "", space: -1 };
}

class ObjectRuleService {
  /**
   * @param {{
   *   objectService?: object|null,
   *   constraintsService?: import("./ConstraintsService").ConstraintsService|null,
   *   designRuleService?: import("./DesignRuleService").DesignRuleService|null,
   *   db?: import("node:sqlite").DatabaseSync|null,
   * }} [opts]
   */
  constructor(opts = {}) {
    /** @type {object|null} */
    this._object = opts.objectService || null;
    /** @type {import("./ConstraintsService").ConstraintsService|null} */
    this._constraints = opts.constraintsService || null;
    /** @type {import("./DesignRuleService").DesignRuleService|null} */
    this._designRule = opts.designRuleService || null;
    /** @type {import("node:sqlite").DatabaseSync|null} */
    this._db = opts.db || null;
  }

  /**
   * @param {object|null} s
   */
  setObjectService(s) {
    this._object = s || null;
  }

  /**
   * @param {import("./ConstraintsService").ConstraintsService|null} s
   */
  setConstraintsService(s) {
    this._constraints = s || null;
  }

  /**
   * @param {import("./DesignRuleService").DesignRuleService|null} s
   */
  setDesignRuleService(s) {
    this._designRule = s || null;
  }

  /**
   * @param {import("node:sqlite").DatabaseSync|null} db
   */
  setDatabase(db) {
    this._db = db || null;
  }

  /**
   * @param {{ object?: Function, constraints?: Function, designRule?: Function, getDatabase?: Function }|null} ws
   */
  setWorkspace(ws) {
    if (!ws) return;
    if (typeof ws.object === "function") this._object = ws.object() || null;
    if (typeof ws.constraints === "function") this._constraints = ws.constraints() || null;
    if (typeof ws.designRule === "function") this._designRule = ws.designRule() || null;
    if (typeof ws.getDatabase === "function") this._db = ws.getDatabase() || null;
  }

  /**
   * 类型/网络重载，或 4 参数导体 ID 重载（见 getRuleSpaceOfConductorIds）。
   *
   * @param {...*} args
   * @returns {{ ruleName: string, space: number }}
   */
  getRuleSpaceOfConductors(...args) {
    if (args.length <= 4) {
      return this.getRuleSpaceOfConductorIds(args[0], args[1], args[2], args[3]);
    }
    return this._getRuleSpaceOfConductorTypes(
      args[0],
      args[1],
      args[2],
      args[3],
      args[4],
      args[5],
      args[6]
    );
  }

  /**
   * @param {number} id1
   * @param {number} id2
   * @param {number} layer
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ruleName: string, space: number }}
   */
  getRuleSpaceOfConductorIds(id1, id2, layer, sql) {
    const objectService = this._object;
    if (!objectService) return emptyRuleSpace();

    const resolved1 = this._resolveConductorFromId(id1, objectService, sql);
    if (!resolved1) return emptyRuleSpace();
    const resolved2 = this._resolveConductorFromId(id2, objectService, sql);
    if (!resolved2) return emptyRuleSpace();

    return this._getRuleSpaceOfConductorTypes(
      resolved1.type,
      resolved1.netId,
      layer,
      resolved2.type,
      resolved2.netId,
      layer,
      sql
    );
  }

  /**
   * @param {number} type1
   * @param {number} net1
   * @param {number} layer1
   * @param {number} type2
   * @param {number} net2
   * @param {number} layer2
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ruleName: string, space: number }}
   */
  _getRuleSpaceOfConductorTypes(type1, net1, layer1, type2, net2, layer2, sql) {
    if (layer1 !== layer2) return emptyRuleSpace();
    if (type1 === DesignRuleObjectType.eNone || type2 === DesignRuleObjectType.eNone) {
      return emptyRuleSpace();
    }

    const constraintsService = this._constraints;
    const designruleService = this._designRule;
    if (!constraintsService || !designruleService) return emptyRuleSpace();

    if (net1 === net2) {
      const strSameSpaceRule = designruleService.getSameSpacing(sql);
      const dNowSpace = designruleService.getSpaceOfRuleLayerObjectTypes(
        strSameSpaceRule,
        layer1,
        type1,
        type2,
        sql
      );
      if (dNowSpace < -1e-6) return emptyRuleSpace();
      return { ruleName: strSameSpaceRule, space: dNowSpace };
    }

    const strDpName1 = constraintsService.getNetDiffPairName(net1, sql);
    const strDpName2 = constraintsService.getNetDiffPairName(net2, sql);
    if (
      strDpName1 &&
      strDpName2 &&
      strDpName1 === strDpName2 &&
      type1 === DesignRuleObjectType.eTrack &&
      type2 === DesignRuleObjectType.eTrack
    ) {
      const strRule = this.getWidthRuleOfNet(net1, sql).ruleName;
      const diffTrackWidthPo = {};
      if (
        strRule &&
        designruleService.getDiffTrackWidthOfRuleLayer(strRule, layer1, diffTrackWidthPo, sql)
      ) {
        const minGap = toNum(diffTrackWidthPo.mingap);
        const gap = minGap > 0 ? minGap : toNum(diffTrackWidthPo.defaultgap);
        if (gap > 0) return { ruleName: "", space: gap };
      }
    }

    // 铜区两侧分别继承网络约束，普通导体对继续使用原有的优先级选择。
    const copper = type1 === DesignRuleObjectType.eCopper || type2 === DesignRuleObjectType.eCopper;
    const vecSpaceRules = copper ? this.getCopperSpaceRules(net1, net2, sql) : this.getSpaceRuleOfNets(net1, net2, sql);
    /** @type {{ ruleName: string, space: number }} */
    let re = emptyRuleSpace();
    for (const rule of vecSpaceRules) {
      const dNowSpace = designruleService.getSpaceOfRuleLayerObjectTypes(
        rule,
        layer1,
        type1,
        type2,
        sql
      );
      if (dNowSpace > re.space + (copper ? 0 : 1e-6)) {
        re = { ruleName: rule, space: dNowSpace };
      }
    }
    return re;
  }

  /**
   * @param {number} net
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ruleName: string, isDiff: boolean }}
   */
  getWidthRuleOfNet(net, sql) {
    const designruleService = this._designRule;
    const constraintsService = this._constraints;
    if (!designruleService || !constraintsService) {
      return { ruleName: "", isDiff: false };
    }

    const strDefault = designruleService.getDefaultTrackWidthRule(sql);
    if (net === 0) {
      return { ruleName: strDefault, isDiff: false };
    }

    const netPo = constraintsService.getNetRecordPoOfNet(net, sql);
    const strDpName = toStr(netPo.diffpair);
    if (strDpName) {
      const strWidthRule = explicitRule(
        constraintsService.getDiffPairRecordPoOfName(strDpName, sql).difftrackwidthrule
      );
      if (!strWidthRule) {
        return { ruleName: designruleService.getDefaultDiffTrackWidthRule(sql), isDiff: true };
      }
      return { ruleName: strWidthRule, isDiff: true };
    }

    const strNetWidthRule = toStr(netPo.widthrule);
    if (strNetWidthRule) {
      return { ruleName: strNetWidthRule, isDiff: false };
    }

    const strNetGroupName = toStr(netPo.netgroup);
    if (strNetGroupName) {
      const strNetGroupWidthRule = toStr(
        constraintsService.getNetGroupRecordPoOfName(strNetGroupName, sql).widthrule
      );
      if (strNetGroupWidthRule) {
        return { ruleName: strNetGroupWidthRule, isDiff: false };
      }
    }

    const strNetClassName = toStr(netPo.netclass);
    if (strNetClassName) {
      const strNetClassWidthRule = toStr(
        constraintsService.getNetClassRecordPoOfName(strNetClassName, sql).widthrule
      );
      if (strNetClassWidthRule) {
        return { ruleName: strNetClassWidthRule, isDiff: false };
      }
    }

    return { ruleName: strDefault, isDiff: false };
  }

  /**
   * @param {number} net
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ minMm: number, maxMm: number }}
   */
  getRuleLengthOfNet(net, sql) {
    const constraintsService = this._constraints;
    if (!constraintsService) return { minMm: -1, maxMm: -1 };
    const netPo = constraintsService.getNetRecordPoOfNet(net, sql);
    return {
      minMm: toNum(netPo.mintotaletchlength),
      maxMm: toNum(netPo.maxtotaletchlength),
    };
  }

  /**
   * @param {number} net1
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ ruleName: string, type: number }}
   */
  getSpaceRuleOfNet(net1, sql) {
    const designruleService = this._designRule;
    const constraintsService = this._constraints;
    if (!designruleService) {
      return { ruleName: "", type: SpaceRuleType.eNone };
    }

    let strDefaultSpace = "";
    if (net1 === 0) {
      strDefaultSpace = designruleService.getSpacingDefault(sql);
      return { ruleName: strDefaultSpace, type: SpaceRuleType.eDefault };
    }
    if (!constraintsService) {
      strDefaultSpace = designruleService.getSpacingDefault(sql);
      return { ruleName: strDefaultSpace, type: SpaceRuleType.eDefault };
    }

    const netPo1 = constraintsService.getNetRecordPoOfNet(net1, sql);
    const strDiffpairName = constraintsService.getNetDiffPairName(net1, sql);
    if (strDiffpairName) {
      const strDiffSpace = explicitRule(
        constraintsService.getDiffPairRecordPoOfName(strDiffpairName, sql).diffnetspace
      );
      if (strDiffSpace) {
        return { ruleName: strDiffSpace, type: SpaceRuleType.eDP };
      }
    } else {
      const strDiffSpace = explicitRule(netPo1.diffnetspace);
      if (strDiffSpace) {
        return { ruleName: strDiffSpace, type: SpaceRuleType.eDP };
      }
    }

    const strNetGroupName = toStr(netPo1.netgroup);
    if (strNetGroupName) {
      const strDiffSpace = explicitRule(
        constraintsService.getNetGroupRecordPoOfName(strNetGroupName, sql).diffnetspace
      );
      if (strDiffSpace) {
        return { ruleName: strDiffSpace, type: SpaceRuleType.eNetGroup };
      }
    }

    const strNetClassName = toStr(netPo1.netclass);
    // V5 C++ 此处误用 strNetGroupName；按 netclass 是否配置读取（修复 copy-paste bug）
    if (strNetClassName) {
      const strDiffSpace = explicitRule(
        constraintsService.getNetClassRecordPoOfName(strNetClassName, sql).diffnetspace
      );
      if (strDiffSpace) {
        return { ruleName: strDiffSpace, type: SpaceRuleType.eNetClass };
      }
    }

    if (strDiffpairName) {
      strDefaultSpace = designruleService.getSpacingDiff2Single(sql);
    }
    if (!strDefaultSpace) {
      strDefaultSpace = designruleService.getSpacingDefault(sql);
    }
    return { ruleName: strDefaultSpace, type: SpaceRuleType.eDefault };
  }

  /**
   * 异网铜区与 DRC 共用的候选矩阵。保留组、差分对及类间约束，同时满足 V5 两侧网络各自的下限。
   * @param {number} net1 第一侧网络 ID
   * @param {number} net2 第二侧网络 ID
   * @param {import("node:sqlite").DatabaseSync|null} [sql] 当前草稿只读连接
   * @returns {string[]} 去重后的矩阵名，调用方按层及对象类型取最大有效间距。
   */
  getCopperSpaceRules(net1, net2, sql) {
    const names = new Set(this.getSpaceRuleOfNets(net1, net2, sql));
    for (const id of [net1, net2]) {
      if (id <= 0) continue;
      // 原有优先级可能让组或差分对遮住另一侧的规则；两端独立解析后再比较数值。
      const local = this.getSpaceRuleOfNet(id, sql);
      // 差分对与电源、另一差分对的缺省值由对象对决定，不能再混入差分对到单线的缺省值。
      if (local.type !== SpaceRuleType.eDefault) names.add(local.ruleName);
      const inherited = this.getInheritedCopperSpaceRule(id, sql);
      if (inherited) names.add(inherited);
    }
    return [...names].filter(Boolean);
  }

  /** V5 异网单侧下限按网络、网类、工程默认依次继承。 */
  getInheritedCopperSpaceRule(id, sql) {
    const net = this._constraints.getNetRecordPoOfNet(id, sql);
    const cls = toStr(net.netclass);
    return explicitRule(net.diffnetspace) ||
      (cls && explicitRule(this._constraints.getNetClassRecordPoOfName(cls, sql).diffnetspace)) ||
      this._designRule.getSpacingDefault(sql);
  }

  /**
   * @param {number} net1
   * @param {number} net2
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {string[]}
   */
  getSpaceRuleOfNets(net1, net2, sql) {
    let parCurrent = this.getSpaceRuleOfNet(net1, sql);
    let parSource = this.getSpaceRuleOfNet(net2, sql);
    const constraintsService = this._constraints;
    if (!constraintsService) return [];

    const netPo1 = constraintsService.getNetRecordPoOfNet(net1, sql);
    const netPo2 = constraintsService.getNetRecordPoOfNet(net2, sql);
    const strNetClass1 = toStr(netPo1.netclass);
    const strNetClass2 = toStr(netPo2.netclass);

    /** @type {{ ruleName: string, type: number }} */
    let parClassClass = { ruleName: "", type: SpaceRuleType.eNone };
    if (strNetClass1 && strNetClass2) {
      const strRule = explicitRule(
        constraintsService.getNetClassClassRecordPoOfName(strNetClass1, strNetClass2, sql).value
      );
      if (strRule) {
        parClassClass = { ruleName: strRule, type: SpaceRuleType.eClassClass };
      }
    }

    if (parCurrent.type < parClassClass.type) {
      parCurrent = { ruleName: parClassClass.ruleName, type: parClassClass.type };
    }
    if (parSource.type < parClassClass.type) {
      parSource = { ruleName: parClassClass.ruleName, type: parClassClass.type };
    }

    if (parCurrent.type === parSource.type) {
      if (parCurrent.type === SpaceRuleType.eDefault) {
        const strDpName1 = constraintsService.getNetDiffPairName(net1, sql);
        const strDpName2 = constraintsService.getNetDiffPairName(net2, sql);
        const designruleService = this._designRule;
        if (!designruleService) return [];

        const firstIsDiff = !!strDpName1;
        const secondIsDiff = !!strDpName2;
        let specialRule = "";
        if (firstIsDiff && secondIsDiff && strDpName1 !== strDpName2) {
          specialRule = designruleService.getSpacingDiff2Diff(sql);
        } else if (firstIsDiff !== secondIsDiff) {
          const singleType = firstIsDiff ? toStr(netPo2.type) : toStr(netPo1.type);
          specialRule =
            singleType === "GND" || singleType === "Power"
              ? designruleService.getSpacingDiff2PowerGnd(sql)
              : designruleService.getSpacingDiff2Single(sql);
        }
        if (specialRule) return [specialRule];
      }

      if (parCurrent.ruleName !== parSource.ruleName) {
        return [parCurrent.ruleName, parSource.ruleName];
      }
      return [parCurrent.ruleName];
    }

    if (parCurrent.type < parSource.type) {
      return [parSource.ruleName];
    }
    return [parCurrent.ruleName];
  }

  /**
   * @param {number} id
   * @param {object} objectService
   * @param {import("node:sqlite").DatabaseSync|null} [sql]
   * @returns {{ type: number, netId: number }|null}
   */
  _resolveConductorFromId(id, objectService, sql) {
    // 与 ObjectService.objectId2Kind 一致：比较表前缀 ObjectNodeTableId。
    const kind = objectId2Kind(id);
    switch (kind) {
      case ObjectNodeTableId.CopperPour: {
        const copperPo = loadObjectProp(objectService, "getCopperOfId", id, sql);
        if (!copperPo) return null;
        return { type: DesignRuleObjectType.eCopper, netId: copperNetId(copperPo) };
      }
      case ObjectNodeTableId.TracePath: {
        const trackPo = loadObjectProp(objectService, "getTrackOfId", id, sql);
        if (!trackPo) return null;
        return {
          type: DesignRuleObjectType.eTrack,
          netId: toNum(trackPo.netId != null ? trackPo.netId : trackPo.net_id),
        };
      }
      case ObjectNodeTableId.ComponentPin: {
        const componentPinPo = loadObjectProp(objectService, "getComponentPinOfId", id, sql);
        if (!componentPinPo) return null;
        if (toBool(componentPinPo.isTestPoint) || toBool(componentPinPo.is_test_point)) {
          return {
            type: DesignRuleObjectType.eTestPin,
            netId: toNum(
              componentPinPo.netId != null ? componentPinPo.netId : componentPinPo.net_id
            ),
          };
        }
        if (toBool(componentPinPo.isMechanical) || toBool(componentPinPo.is_mechanical)) {
          return null;
        }
        const layerFrom = toNum(
          componentPinPo.layerFromId != null
            ? componentPinPo.layerFromId
            : componentPinPo.layer_from_id
        );
        const layerTo = toNum(
          componentPinPo.layerToId != null ? componentPinPo.layerToId : componentPinPo.layer_to_id
        );
        const pinType =
          layerFrom === layerTo
            ? DesignRuleObjectType.eSmdPin
            : DesignRuleObjectType.eThroughPin;
        return {
          type: pinType,
          netId: toNum(
            componentPinPo.netId != null ? componentPinPo.netId : componentPinPo.net_id
          ),
        };
      }
      case ObjectNodeTableId.Via: {
        const viaPo = loadObjectProp(objectService, "getViaOfId", id, sql);
        if (!viaPo) return null;
        if (toBool(viaPo.isMechanical) || toBool(viaPo.is_mechanical)) return null;
        let viaType = DesignRuleObjectType.eThroughVia;
        if (toBool(viaPo.isBlindBuried) || toBool(viaPo.is_blind_buried)) {
          viaType = DesignRuleObjectType.eBBVia;
        } else if (toBool(viaPo.isTestPoint) || toBool(viaPo.is_test_point)) {
          viaType = DesignRuleObjectType.eTestVia;
        } else if (toBool(viaPo.ismicro) || toBool(viaPo.isMicro)) {
          viaType = DesignRuleObjectType.eMicroVia;
        }
        return {
          type: viaType,
          netId: toNum(viaPo.netId != null ? viaPo.netId : viaPo.net_id),
        };
      }
      default:
        return null;
    }
  }
}

module.exports = {
  ObjectRuleService,
  SpaceRuleType,
  DesignRuleObjectType,
  ObjectNodeTableId,
};
