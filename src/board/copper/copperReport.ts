/** 铺铜诊断纯值合同；时间单位毫秒，几何长度单位 DBU。 */
export type CopperReport = {
  /** 同一层任务组内铜区共用此诊断，不能跨铜区累加。input 含线程启动，output 含消息等待。 */
  layer_timing_ms?: { queued: number; input: number; init: number; compute: number; output: number };
  separated_contacts?: number; obstacle_candidates?: number; obstacle_total?: number;
  ok: boolean; offset_mode: string; material_representation: string; chord_error_dbu: number;
  clearance_margin_dbu: number; native_only: boolean; native_arcs: number; engineering_alignment: string;
  coordinate_grid_dbu: number; construction_guard_dbu: number; source_domain_verified: boolean;
  full_contact_rounds: number; full_contact_rejected: number; full_contact_scanned: number;
  publication_source_reused: boolean; publication_rounding: boolean; min_width_dbu: number; quantization_dbu: number;
  /** 对齐 V5 EmptyActual：非空、障碍完全覆盖或显式规则删除全部材料。 */
  empty_cause: "not_empty" | "blocker_cover" | "rule_removed";
  /** 热桥生成前，按外环面积过滤的主体数量。 */
  body_filter?: { before: number; removed: number };
  /** 最终普通铜发布各阶段的区域数，用于证明空结果形成于哪一阶段。 */
  ordinary_publication?: { safe_regions: number; eroded_regions: number; restored_regions: number; output_regions: number };
  /** 包含在 thermal_ms 内，按当前精度的最后一轮生成累计。 */
  thermal_timing_ms?: Record<string, number>;
  thermal_counts?: Record<string, number>;
  thermal: { source: string; count: number; min: number; max: number; ok: boolean }[];
  islands?: { connected: number; isolated: number; regions: { index: number; connected: boolean }[]; removed?: number };
  thermal_refined: boolean; coarse_trial_ms: number; thermal_isolation_before_opening: boolean;
  thermal_generation_passes: number; island_filter_passes: number; elapsed_ms: number;
  /** 普通铜准备和发布子阶段耗时，包含在外层计时内。 */
  ordinary_timing_ms?: Record<string, number>;
  /** 障碍扩边的连续子阶段，均已包含在 expand_ms 内。 */
  expand_timing_ms?: Record<string, number>;
  higher_offset_cache?: { hits: number; transferred?: number; misses: number; empty: number; evictions: number; skipped: number; retained_bytes: number };
  /** 几何适配器各阶段累计毫秒及跨 JS/WASM 边界的顶点数，已包含在外层耗时。 */
  wasm_profile?: ReturnType<typeof import("../../geometry/clipRegionBool").newClipProfile>;
  /** Full阶段墙钟分解及其内部谓词成本；scan_ms包含predicate时间，不可重复相加。 */
  full_timing_ms?: Record<string, number>;
  full_predicate_ms?: Record<string, number>;
  full_predicate_calls?: Record<string, number>;
  /** 结果校验不重叠分段；总和包含在 check_ms 内。 */
  check_timing_ms?: Record<string, number>;
};

