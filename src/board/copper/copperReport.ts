/** 铺铜诊断纯值合同；时间单位毫秒，几何长度单位 DBU。 */
export type CopperReport = {
  ok: boolean; offset_mode: string; material_representation: string; chord_error_dbu: number;
  clearance_margin_dbu: number; native_only: boolean; native_arcs: number; engineering_alignment: string;
  coordinate_grid_dbu: number; construction_guard_dbu: number; source_domain_verified: boolean;
  full_contact_rounds: number; full_contact_rejected: number; full_contact_scanned: number;
  publication_source_reused: boolean; publication_rounding: boolean; min_width_dbu: number; quantization_dbu: number;
  thermal: { source: string; count: number; min: number; max: number; ok: boolean }[];
  islands?: { connected: number; isolated: number; regions: { index: number; connected: boolean }[]; removed?: number };
  thermal_refined: boolean; coarse_trial_ms: number; thermal_isolation_before_opening: boolean;
  thermal_generation_passes: number; island_filter_passes: number; elapsed_ms: number;
  /** 普通铜准备和发布子阶段耗时，包含在外层计时内。 */
  ordinary_timing_ms?: Record<string, number>;
  /** 几何适配器各阶段累计毫秒及跨 JS/WASM 边界的顶点数，已包含在外层耗时。 */
  wasm_profile?: ReturnType<typeof import("../../geometry/clipRegionBool").newClipProfile>;
  /** Full阶段墙钟分解及其内部谓词成本；scan_ms包含predicate时间，不可重复相加。 */
  full_timing_ms?: Record<string, number>;
  full_predicate_ms?: Record<string, number>;
  full_predicate_calls?: Record<string, number>;
  /** 结果校验不重叠分段；总和包含在 check_ms 内。 */
  check_timing_ms?: Record<string, number>;
};

