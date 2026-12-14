/**
 * 数据字典导出：表/列元数据。
 * 业务层经 getTableMeta / assertColumn 访问，勿硬编码列名散落。
 * 源：HQ PCB V5 Data Dictionary / trunk v1.0
 */

export type SqlType = "INTEGER" | "REAL" | "TEXT" | "BLOB" | string;

export interface ColumnMeta {
  name: string;
  sqlType: SqlType;
  defaultValue: string;
}

export interface TableMeta {
  name: string;
  columns: readonly ColumnMeta[];
}

/** @type {Readonly<Record<string, TableMeta>>} */
const TABLE_META = Object.freeze({
  "area_figure": {
    name: "area_figure",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "owner_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "obj_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "figure_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "figure_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "geometry_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "source_shape_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "usage_raw", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "origin_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "origin_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_filled", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_locked", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_highlighted", sqlType: "INTEGER", defaultValue: "0" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "diameter_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "corner_radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "polygon_side_count", sqlType: "INTEGER", defaultValue: "0" },
    { name: "dash_style", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "corner_usage", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "raw_geom_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "area_figure_contour": {
    name: "area_figure_contour",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "area_figure_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "contour_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "area_figure_segment": {
    name: "area_figure_segment",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "contour_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "x1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cx", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cy", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius", sqlType: "INTEGER", defaultValue: "0" },
    { name: "clockwise", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "component_attribute": {
    name: "component_attribute",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "attrScope", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "attrName", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "attrValue", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "rawPair", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "component_def": {
    name: "component_def",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "0" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "rx", sqlType: "REAL", defaultValue: "0.0" },
    { name: "ry", sqlType: "REAL", defaultValue: "0.0" },
    { name: "rz", sqlType: "REAL", defaultValue: "0.0" },
    { name: "dx", sqlType: "REAL", defaultValue: "0.0" },
    { name: "dy", sqlType: "REAL", defaultValue: "0.0" },
    { name: "dz", sqlType: "REAL", defaultValue: "0.0" },
    { name: "standoff", sqlType: "REAL", defaultValue: "0.0" },
    { name: "has_standoff", sqlType: "INTEGER", defaultValue: "0" },
    { name: "seatZ", sqlType: "REAL", defaultValue: "0.0" },
    { name: "step", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "component_instance": {
    name: "component_instance",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "refdes", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "instance_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "package_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "symbol_def_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "com_def_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "angle_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "is_mirrored", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "placed_flag", sqlType: "INTEGER", defaultValue: "0" },
    { name: "highlight_flag", sqlType: "INTEGER", defaultValue: "0" },
    { name: "custom_attr_raw", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "component_pin": {
    name: "component_pin",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "symbol_pin_def_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "net_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "abs_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "abs_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_from_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_to_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "is_mechanical", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_test_point", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "connectivity_edge": {
    name: "connectivity_edge",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layerId", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "srcType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "dstType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "contactType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "xMm", sqlType: "TEXT", defaultValue: "0" },
    { name: "yMm", sqlType: "TEXT", defaultValue: "0" },
    { name: "rawSource", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "constraint_diff_pair": {
    name: "constraint_diff_pair",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "member", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diffnetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "samenetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "difftrackwidthrule", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "defaultvia", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "maxuncoupledlength", sqlType: "REAL", defaultValue: "0.0" },
    { name: "statictolerance", sqlType: "REAL", defaultValue: "0.0" },
    { name: "dynamicmaxlength", sqlType: "REAL", defaultValue: "0.0" },
    { name: "dynamictolerance", sqlType: "REAL", defaultValue: "0.0" }
    ],
  },
  "constraint_match_group": {
    name: "constraint_match_group",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "member", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "relativedelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "baseline", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "constraint_net": {
    name: "constraint_net",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "netname", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diffnetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "samenetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "widthrule", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "defaultvia", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "type", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "netclass", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diffpair", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "netgroup", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "matchgroup", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "voltage", sqlType: "REAL", defaultValue: "0.0" },
    { name: "requiredtestpoint", sqlType: "REAL", defaultValue: "0.0" },
    { name: "backdrillmaxpthstub", sqlType: "REAL", defaultValue: "0.0" },
    { name: "rats", sqlType: "INTEGER", defaultValue: "0" },
    { name: "topology", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "maxstublength", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "viacount", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "targetimpedence", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pinpairsmode", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pin1delay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pin2delay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "minpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "maxpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pinpairminpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pinpairmaxpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "mintotaletchlength", sqlType: "REAL", defaultValue: "0.0" },
    { name: "maxtotaletchlength", sqlType: "REAL", defaultValue: "0.0" },
    { name: "color", sqlType: "INTEGER", defaultValue: "0" },
    { name: "colorvalid", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "constraint_net_class": {
    name: "constraint_net_class",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "member", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diffnetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "samenetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "widthrule", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "defaultvia", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "constraint_net_class_class": {
    name: "constraint_net_class_class",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "netclass1", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "netclass2", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "value", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "constraint_net_group": {
    name: "constraint_net_group",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "member", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diffnetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "samenetspace", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "widthrule", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "defaultvia", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "type", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "voltage", sqlType: "REAL", defaultValue: "0.0" },
    { name: "requiredtestpoint", sqlType: "REAL", defaultValue: "0.0" },
    { name: "backdrillmaxpthstub", sqlType: "REAL", defaultValue: "0.0" },
    { name: "topology", sqlType: "REAL", defaultValue: "0.0" },
    { name: "maxstublength", sqlType: "REAL", defaultValue: "0.0" },
    { name: "viacount", sqlType: "REAL", defaultValue: "0.0" },
    { name: "targetimpedence", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pinpairsmode", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pin1delay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "pin2delay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "minpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "maxpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "mintotaletchlength", sqlType: "REAL", defaultValue: "0.0" },
    { name: "maxtotaletchlength", sqlType: "REAL", defaultValue: "0.0" }
    ],
  },
  "constraint_pin_pair": {
    name: "constraint_pin_pair",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "pinpair", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "netid", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "minpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "maxpropdelay", sqlType: "REAL", defaultValue: "0.0" },
    { name: "matchGroup", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "copper_pour": {
    name: "copper_pour",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "owner_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "obj_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "shape_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "figure_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "geometry_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "is_filled", sqlType: "INTEGER", defaultValue: "0" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "diameter_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "corner_radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "polygon_side_count", sqlType: "INTEGER", defaultValue: "0" },
    { name: "raw_geom_json", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "net_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "is_locked", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_highlighted", sqlType: "INTEGER", defaultValue: "0" },
    { name: "zone_row_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "island_index", sqlType: "INTEGER", defaultValue: "0" },
    { name: "min_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "min_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "max_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "max_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_teardrop", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "copper_pour_contour": {
    name: "copper_pour_contour",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "region_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "contour_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_closed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "ring_data", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "copper_pour_geometry": {
    name: "copper_pour_geometry",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "pour_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "geom_role", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "source_rev", sqlType: "INTEGER", defaultValue: "1" },
    { name: "generation", sqlType: "INTEGER", defaultValue: "0" },
    { name: "fill_state", sqlType: "INTEGER", defaultValue: "0" },
    { name: "options_hash", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diagnostic", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "origin", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "copper_pour_region": {
    name: "copper_pour_region",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "geometry_id", sqlType: "INTEGER", defaultValue: "-1" }
    ],
  },
  "copper_pour_segment": {
    name: "copper_pour_segment",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "contour_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "x1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cx", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cy", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "start_angle_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "sweep_angle_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "clockwise", sqlType: "INTEGER", defaultValue: "0" },
    { name: "extra_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "definitions": {
    name: "definitions",
    columns: [
    { name: "id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "kind", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "revision", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "design": {
    name: "design",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "designName", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "unitName", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "sourceFile", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "designrule_bb_via": {
    name: "designrule_bb_via",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "padstack_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "start", sqlType: "INTEGER", defaultValue: "0" },
    { name: "end", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "designrule_diff_track_width": {
    name: "designrule_diff_track_width",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer", sqlType: "INTEGER", defaultValue: "0" },
    { name: "widthrulename", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "defaultwidth", sqlType: "REAL", defaultValue: "0.2" },
    { name: "minwidth", sqlType: "REAL", defaultValue: "0.15" },
    { name: "maxwidth", sqlType: "REAL", defaultValue: "-1.0" },
    { name: "neckwidth", sqlType: "REAL", defaultValue: "-1.0" },
    { name: "defaultgap", sqlType: "REAL", defaultValue: "0.1" },
    { name: "mingap", sqlType: "REAL", defaultValue: "0.1" },
    { name: "charz", sqlType: "REAL", defaultValue: "75.0" },
    { name: "neckgap", sqlType: "REAL", defaultValue: "0.1" }
    ],
  },
  "designrule_space": {
    name: "designrule_space",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "object1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "object2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "space", sqlType: "REAL", defaultValue: "0.2" },
    { name: "layer", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rulename", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "designrule_track_width": {
    name: "designrule_track_width",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer", sqlType: "INTEGER", defaultValue: "0" },
    { name: "widthrulename", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "defaultwidth", sqlType: "REAL", defaultValue: "0.2" },
    { name: "minwidth", sqlType: "REAL", defaultValue: "0.15" },
    { name: "maxwidth", sqlType: "REAL", defaultValue: "-1.0" },
    { name: "neckwidth", sqlType: "REAL", defaultValue: "-1.0" }
    ],
  },
  "designrule_via": {
    name: "designrule_via",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "padstackname", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "isvia", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "designrule_via_space": {
    name: "designrule_via_space",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "padstack1", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "padstack2", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "clearance", sqlType: "REAL", defaultValue: "0.2" }
    ],
  },
  "drill_geometry": {
    name: "drill_geometry",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "drill_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "drill_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "shape_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "diameter_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "slot_width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "slot_height_mm", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "global": {
    name: "global",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "key", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "value", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "graphic_label": {
    name: "graphic_label",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "origin_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "origin_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "font_family", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "font_type", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "text_kind", sqlType: "INTEGER", defaultValue: "0" },
    { name: "stroke_font", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "font_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "stroke_width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_use_ttfonts", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_designator", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_comment", sqlType: "INTEGER", defaultValue: "0" },
    { name: "font_size_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "text_width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "text_height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "line_gap", sqlType: "INTEGER", defaultValue: "0" },
    { name: "text_align", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "text_baseline", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "origin_type", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "orientation", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "text", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "is_mirrored", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_bold", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_italic", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_inverted", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_inverted_rect", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_special_deal", sqlType: "INTEGER", defaultValue: "0" },
    { name: "box_left_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "box_bottom_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "box_width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "box_height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_mult_line", sqlType: "INTEGER", defaultValue: "0" },
    { name: "properties_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "graphic_object": {
    name: "graphic_object",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "owner_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "obj_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "obj_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "parent_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "net_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "is_locked", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_highlighted", sqlType: "INTEGER", defaultValue: "0" },
    { name: "geom_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "graphic_path": {
    name: "graphic_path",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "source_shape_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "usage_raw", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "origin_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "origin_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "line_width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "corner_radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "dash_style", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "corner_usage", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "is_closed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "raw_geom_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "graphic_path_segment": {
    name: "graphic_path_segment",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "graphic_path_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "x1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cx_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cy_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "clockwise", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "graphic_barcode": {
    name: "graphic_barcode",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layerId", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "originXMm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "originYMm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "markKind", sqlType: "INTEGER", defaultValue: "0" },
    { name: "barcodeType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "barcodeName", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "content", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "textHeightMm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "codeHeightMm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "areaWidthMm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "areaHeightMm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "isInverted", sqlType: "INTEGER", defaultValue: "0" },
    { name: "showText", sqlType: "INTEGER", defaultValue: "1" },
    { name: "rotationDeg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "isMirrored", sqlType: "INTEGER", defaultValue: "0" },
    { name: "fontFamily", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "paramsJson", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "layer": {
    name: "layer",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "cad_layer_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "logical_layer_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_group", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "is_conductor", sqlType: "INTEGER", defaultValue: "0" },
    { name: "conductor_index", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_visible", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "layer_configuration": {
    name: "layer_configuration",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "mode", sqlType: "INTEGER", defaultValue: "2" },
    { name: "last_mode", sqlType: "INTEGER", defaultValue: "0" },
    { name: "angle", sqlType: "INTEGER", defaultValue: "0" },
    { name: "pitch", sqlType: "INTEGER", defaultValue: "5" },
    { name: "width", sqlType: "INTEGER", defaultValue: "1" },
    { name: "outline", sqlType: "INTEGER", defaultValue: "2" },
    { name: "r", sqlType: "INTEGER", defaultValue: "255" },
    { name: "g", sqlType: "INTEGER", defaultValue: "255" },
    { name: "b", sqlType: "INTEGER", defaultValue: "255" },
    { name: "a", sqlType: "INTEGER", defaultValue: "255" },
    { name: "selected", sqlType: "INTEGER", defaultValue: "1" }
    ],
  },
  "layer_stack": {
    name: "layer_stack",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "template_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "ordinal", sqlType: "INTEGER", defaultValue: "0" },
    { name: "page_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "system_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_type", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "function_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "fpc_layer", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "thickness", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "material", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "conductivity", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "dielectric", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "loss_tangent", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "pin_suppressed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "via_suppressed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "plot_negative", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "layer_stack_material": {
    name: "layer_stack_material",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "template_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "ordinal", sqlType: "INTEGER", defaultValue: "0" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "material", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "function_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "thickness", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "tolerance_add", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "tolerance_sub", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "weight", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "conductivity", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "dielectric", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "loss", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "layer_stack_template": {
    name: "layer_stack_template",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "template_key", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "conductor_count", sqlType: "INTEGER", defaultValue: "0" },
    { name: "fpc_enabled", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_current", sqlType: "INTEGER", defaultValue: "0" },
    { name: "ordinal", sqlType: "INTEGER", defaultValue: "0" },
    { name: "updated_at", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "manufacturing_definitions": {
    name: "manufacturing_definitions",
    columns: [
    { name: "id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "kind", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "revision", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "net_classes": {
    name: "net_classes",
    columns: [
    { name: "id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "netlist": {
    name: "netlist",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "net_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "comp_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "package_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "pin_num", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "pin_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "footprint", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "net_node": {
    name: "net_node",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "nodeType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "refdes", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "pinNumber", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layerId", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "xMm", sqlType: "TEXT", defaultValue: "0" },
    { name: "yMm", sqlType: "TEXT", defaultValue: "0" }
    ],
  },
  "object_node": {
    name: "object_node",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "object_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "parent_node_id", sqlType: "INTEGER", defaultValue: "" },
    { name: "sort_order", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "objects": {
    name: "objects",
    columns: [
    { name: "id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "kind", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "revision", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "net_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "owner_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "definition_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "flags", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "header_blob", sqlType: "BLOB", defaultValue: "" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "pad_geometry": {
    name: "pad_geometry",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_scope", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "pad_use_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "figure_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "geometry_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "shape_class", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "diameter_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "corner_radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "polygon_side_count", sqlType: "INTEGER", defaultValue: "0" },
    { name: "offset_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "offset_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "raw_geom_json", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "raw_vx_item", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "padstack_def": {
    name: "padstack_def",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "padstack_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "definition_key", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "fpt_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "version_major", sqlType: "INTEGER", defaultValue: "0" },
    { name: "version_minor", sqlType: "INTEGER", defaultValue: "0" },
    { name: "signature_content", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "unit_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "object_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "usage_raw", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "drill_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "drill_layer_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_from_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_to_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "suppress_ui_pads", sqlType: "INTEGER", defaultValue: "0" },
    { name: "number", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "hole_rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "raw_definition", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "project_meta": {
    name: "project_meta",
    columns: [
    { name: "key", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "value", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "rat": {
    name: "rat",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "netId", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "x1Mm", sqlType: "REAL", defaultValue: "0.0" },
    { name: "y1Mm", sqlType: "REAL", defaultValue: "0.0" },
    { name: "x2Mm", sqlType: "REAL", defaultValue: "0.0" },
    { name: "y2Mm", sqlType: "REAL", defaultValue: "0.0" }
    ],
  },
  "relations": {
    name: "relations",
    columns: [
    { name: "ordinal", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "source_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "target_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "kind", sqlType: "INTEGER", defaultValue: "0" },
    { name: "role", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "render_feature_projection_cache": {
    name: "render_feature_projection_cache",
    columns: [
    { name: "feature_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "object_kind", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "object_revision", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cache_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "rules": {
    name: "rules",
    columns: [
    { name: "id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "revision", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "signal_definitions": {
    name: "signal_definitions",
    columns: [
    { name: "id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "kind", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "revision", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_version", sqlType: "INTEGER", defaultValue: "0" },
    { name: "payload_codec", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "symbol_def": {
    name: "symbol_def",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "footprint_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "package_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "definition_key", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "fpt_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "version_major", sqlType: "INTEGER", defaultValue: "0" },
    { name: "version_minor", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_test_point", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_min_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_min_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_max_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_max_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "pin_objs_raw", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "raw_definition", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "trace_path": {
    name: "trace_path",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "net_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "branch_key", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_etch", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_fixed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_locked", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_read_only", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_count", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "prop_raw", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "symbol_pin_def": {
    name: "symbol_pin_def",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "padstack_def_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "pin_number", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "pin_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "loc_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "loc_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "offset_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "offset_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_mirrored", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_mechanical", sqlType: "INTEGER", defaultValue: "0" },
    { name: "padstack_object_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "raw_pin_obj", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "trace_path_connection": {
    name: "trace_path_connection",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "connType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "connCount", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "trace_path_endpoint": {
    name: "trace_path_endpoint",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "endpointRole", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "targetType", sqlType: "INTEGER", defaultValue: "0" },
    { name: "xMm", sqlType: "TEXT", defaultValue: "0" },
    { name: "yMm", sqlType: "TEXT", defaultValue: "0" }
    ],
  },
  "trace_segment": {
    name: "trace_segment",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "x1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cx_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cy_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "clockwise", sqlType: "INTEGER", defaultValue: "0" },
    { name: "raw_geom_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "via": {
    name: "via",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "net_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "padstackdef_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "via_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rotation_deg", sqlType: "REAL", defaultValue: "0.0" },
    { name: "mirror_type", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_min_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_min_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_max_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "bbox_max_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_from_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "layer_to_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "is_blind_buried", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_fixed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_locked", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_mechanical", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_test_point", sqlType: "INTEGER", defaultValue: "0" },
    { name: "ismicro", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_tented_top", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "is_tented_bottom", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "custom_attr_raw", sqlType: "TEXT", defaultValue: "''" }
    ],
  },
  "view_configuration": {
    name: "view_configuration",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "r", sqlType: "INTEGER", defaultValue: "0" },
    { name: "g", sqlType: "INTEGER", defaultValue: "0" },
    { name: "b", sqlType: "INTEGER", defaultValue: "0" },
    { name: "a", sqlType: "INTEGER", defaultValue: "255" },
    { name: "outline", sqlType: "INTEGER", defaultValue: "0" },
    { name: "fill_mode", sqlType: "INTEGER", defaultValue: "2" },
    { name: "fill_angle", sqlType: "INTEGER", defaultValue: "0" },
    { name: "fill_pitch", sqlType: "INTEGER", defaultValue: "5" },
    { name: "fill_width", sqlType: "INTEGER", defaultValue: "1" },
    { name: "visibled", sqlType: "INTEGER", defaultValue: "1" },
    { name: "color_valid", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "line_figure": {
    name: "line_figure",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "figure_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "origin_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "origin_y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "line_width_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_closed", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_locked", sqlType: "INTEGER", defaultValue: "0" },
    { name: "raw_geom_json", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "line_figure_segment": {
    name: "line_figure_segment",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "line_figure_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "x1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cx_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cy_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "clockwise", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "project_font": {
    name: "project_font",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "0" },
    { name: "display_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "family_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "format", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "content_sha256", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "face_index", sqlType: "INTEGER", defaultValue: "0" },
    { name: "font_local", sqlType: "INTEGER", defaultValue: "0" },
    { name: "weight", sqlType: "INTEGER", defaultValue: "0" },
    { name: "italic", sqlType: "INTEGER", defaultValue: "0" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" }
    ],
  },
  "project_actived_scheme": {
    name: "project_actived_scheme",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "group_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "scheme_name", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "project_display_canvas": {
    name: "project_display_canvas",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "dot", sqlType: "INTEGER", defaultValue: "0" },
    { name: "visible", sqlType: "INTEGER", defaultValue: "1" },
    { name: "snap", sqlType: "INTEGER", defaultValue: "1" },
    { name: "temp", sqlType: "INTEGER", defaultValue: "0" },
    { name: "offset_x", sqlType: "REAL", defaultValue: "0.0" },
    { name: "offset_y", sqlType: "REAL", defaultValue: "0.0" },
    { name: "color", sqlType: "INTEGER", defaultValue: "0" },
    { name: "library_dir", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "update_time", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "project_library_pathes": {
    name: "project_library_pathes",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "kind", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "ordinal", sqlType: "INTEGER", defaultValue: "0" },
    { name: "path", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "enable", sqlType: "INTEGER", defaultValue: "1" }
    ],
  },
  "project_options": {
    name: "project_options",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "value", sqlType: "TEXT", defaultValue: "\"\"" }
    ],
  },
  "project_supported_schemes": {
    name: "project_supported_schemes",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "group_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "scheme_name", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "step_x", sqlType: "REAL", defaultValue: "0.0" },
    { name: "step_y", sqlType: "REAL", defaultValue: "0.0" },
    { name: "count_x", sqlType: "INTEGER", defaultValue: "0" },
    { name: "count_y", sqlType: "INTEGER", defaultValue: "0" },
    { name: "ordinal", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "project_image": {
    name: "project_image",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "" },
    { name: "display_name", sqlType: "TEXT", defaultValue: "''" },
    { name: "file_name", sqlType: "TEXT", defaultValue: "''" },
    { name: "format", sqlType: "TEXT", defaultValue: "''" },
    { name: "byte_size", sqlType: "INTEGER", defaultValue: "0" },
    { name: "content_sha256", sqlType: "TEXT", defaultValue: "''" },
    { name: "pixel_width", sqlType: "INTEGER", defaultValue: "0" },
    { name: "pixel_height", sqlType: "INTEGER", defaultValue: "0" },
    { name: "data_blob", sqlType: "BLOB", defaultValue: "" },
    { name: "created_ms", sqlType: "INTEGER", defaultValue: "0" },
    { name: "properties_json", sqlType: "TEXT", defaultValue: "" }
    ],
  },
  "graphic_image": {
    name: "graphic_image",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "0" },
    { name: "layer_id", sqlType: "INTEGER", defaultValue: "0" },
    { name: "image_id", sqlType: "INTEGER", defaultValue: "0" },
    { name: "origin_x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "height_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "rotation_deg", sqlType: "INTEGER", defaultValue: "0" },
    { name: "is_mirrored", sqlType: "INTEGER", defaultValue: "0" },
    { name: "content_sha256", sqlType: "TEXT", defaultValue: "''" },
    { name: "file_name", sqlType: "TEXT", defaultValue: "''" },
    { name: "properties_json", sqlType: "TEXT", defaultValue: "''" }
    ],
  },
  "pad_geometry_contour": {
    name: "pad_geometry_contour",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "pad_geometry_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "contour_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "pad_geometry_contour_segment": {
    name: "pad_geometry_contour_segment",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "contour_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "seq_no", sqlType: "INTEGER", defaultValue: "0" },
    { name: "segment_type", sqlType: "INTEGER", defaultValue: "1" },
    { name: "x1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y1", sqlType: "INTEGER", defaultValue: "0" },
    { name: "x2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y2", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cx", sqlType: "INTEGER", defaultValue: "0" },
    { name: "cy", sqlType: "INTEGER", defaultValue: "0" },
    { name: "radius", sqlType: "INTEGER", defaultValue: "0" },
    { name: "clockwise", sqlType: "INTEGER", defaultValue: "0" }
    ],
  },
  "backdrill_operation": {
    name: "backdrill_operation",
    columns: [
    { name: "id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "target_kind", sqlType: "INTEGER", defaultValue: "0" },
    { name: "target_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "source_drill_geometry_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "rule_id", sqlType: "TEXT", defaultValue: "\"\"" },
    { name: "x_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "y_mm", sqlType: "INTEGER", defaultValue: "0" },
    { name: "from_layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "to_layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "no_cut_layer_id", sqlType: "INTEGER", defaultValue: "-1" },
    { name: "source_drill_diameter", sqlType: "INTEGER", defaultValue: "0" },
    { name: "backdrill_diameter", sqlType: "INTEGER", defaultValue: "0" },
    { name: "drill_depth", sqlType: "INTEGER", defaultValue: "0" },
    { name: "manufacturing_stub_length", sqlType: "INTEGER", defaultValue: "0" },
    { name: "remaining_stub_length", sqlType: "INTEGER", defaultValue: "0" },
    { name: "max_pth_stub", sqlType: "INTEGER", defaultValue: "0" },
    { name: "min_pin_pth", sqlType: "INTEGER", defaultValue: "0" },
    { name: "diameter_oversize", sqlType: "INTEGER", defaultValue: "0" },
    { name: "antipad_oversize", sqlType: "INTEGER", defaultValue: "0" },
    { name: "keepout_expansion", sqlType: "INTEGER", defaultValue: "0" },
    { name: "regular_pad_reduction", sqlType: "INTEGER", defaultValue: "0" },
    { name: "solder_mask_expansion", sqlType: "INTEGER", defaultValue: "0" }
    ],
  }
});

/**
 * @param {string} table
 * @returns {TableMeta | undefined}
 */
function getTableMeta(table) {
  return TABLE_META[String(table)];
}

/**
 * @param {string} table
 * @param {string} column
 * @returns {boolean}
 */
function hasColumn(table, column) {
  const meta = getTableMeta(table);
  if (!meta) return false;
  return meta.columns.some((c) => c.name === column);
}

/**
 * @param {string} table
 * @param {string} column
 */
function assertColumn(table, column) {
  if (!hasColumn(table, column)) {
    throw new Error("orm: unknown column " + table + "." + column);
  }
}

function allTableNames() {
  return Object.keys(TABLE_META);
}

export { TABLE_META, getTableMeta, hasColumn, assertColumn, allTableNames };
