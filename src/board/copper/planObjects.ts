import type { CurvePoint, CurveSet } from "../../geometry/curveTypes";
import type { StrokePath } from "../../geometry/engineeringStroke";

/** 纯值对象快照，可随计算计划跨 worker 传递；本体、中心和间距单位 DBU。 */
export type CopperContact = {
  id: string;
  net: number;
  layer: number;
  kind: "smd" | "through" | "via" | "track";
  body: CurveSet;
  /** 同一路径用于物理接触和 Full 失连后的解析外扩。 */
  trackPath?: StrokePath;
  segmentIds?: string[];
  center?: CurvePoint;
  clearance: number;
  /** Full 电气包络基础间距，不含造型附加值；旧计划缺失时不能猜测。 */
  baseClearance?: number;
  connection: {
    pattern: "full" | "none" | "ortho" | "diag" | "eight";
    min: number; max: number; width: number; oversize: number; gap?: number;
  };
  /** 原始投影参数；保留来源字段单位（焊盘 angle 为度），不作为统一计算接口。 */
  source: Record<string, unknown>;
};

/** BASE 负责预留范围；ACTUAL 为已完成的实际铜，空数组也是有效结果。 */
export type CopperHigher = {
  id: string; clearance: number; baseClearance?: number; base: CurveSet; actual: CurveSet;
};
