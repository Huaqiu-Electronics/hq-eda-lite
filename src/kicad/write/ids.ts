/**
 * 与 V5 ObjectNodeTableIds.h 共用的持久化表号，左移 48 位后与表内序号合成对象 ID。
 * 保留历史空号，新增表只追加编号，避免已有工程中的对象引用被重新解释。
 */

export const TableId = {
  SymbolDef: 1,
  PadstackDef: 2,
  SymbolPinDef: 3,
  DrillGeometry: 4,
  PadGeometry: 5,
  AreaFigure: 6,
  GraphicLabel: 7,
  GraphicPath: 8,
  GraphicPathSegment: 9,
  ComponentInstance: 10,
  ComponentPin: 11,
  Design: 12,
  Layer: 13,
  LayerStack: 14,
  Netlist: 16,
  NetNode: 17,
  ObjectNode: 18,
  ComponentAttribute: 19,
  ConnectivityEdge: 20,
  CopperPour: 21,
  CopperPourContour: 22,
  CopperPourGeometry: 23,
  CopperPourRegion: 24,
  CopperPourSegment: 25,
  GraphicObject: 26,
  Rat: 27,
  TracePath: 28,
  TracePathConnection: 29,
  TracePathEndpoint: 30,
  TraceSegment: 31,
  Via: 32,
  AreaFigureContour: 33,
  AreaFigureSegment: 34,
  BoardOutline: 35,
  FreePad: 36,
  ComponentDef: 37,
  Annotation: 38,
  DimensionObject: 39,
  GraphicBarcode: 40,
  GraphicImage: 41,
  RuleDef: 42,
  MfgProfile: 43,
  Relation: 44,
  PadOverride: 45,
  RenderCache: 52,
  HitCache: 53,
  LineFigure: 54,
  LineFigureSegment: 55,
  PadGeometryContour: 56,
  PadGeometryContourSegment: 57,
  BackdrillOperation: 58,
  // component_instance.group_id 引用此表的完整对象 ID，未分组时使用 -1。
  ComponentGroup: 59,
} as const;

export type TableIdValue = (typeof TableId)[keyof typeof TableId];

/** Alias used by some writers. */
export const TBL = TableId;
