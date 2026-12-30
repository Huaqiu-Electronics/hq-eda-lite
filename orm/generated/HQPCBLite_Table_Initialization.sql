-- HQ PCB V5 Data Dictionary Tables Initialization SQL
-- Namespace: hq_pcb_v5_data_dictionary_sqlite
-- Dialect: sqlite
-- Generated: 2026-12-29T03:48:48.166Z
-- Branch: trunk
-- Version: 1.0
-- Baseline: empty dictionary
--
-- Note: Statements are SQLite DDL for dictionary physical tables.
--       Namespace: hq_pcb_v5_data_dictionary_sqlite. Column types use SQLite affinities.

-- [Tables] Added table: area_figure
-- 非导电区域(area_figure)。
CREATE TABLE "area_figure" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "owner_type" INTEGER NOT NULL DEFAULT 0,
  "obj_type" INTEGER NOT NULL DEFAULT 0,
  "figure_type" INTEGER NOT NULL DEFAULT 0,
  "figure_name" TEXT NOT NULL DEFAULT '',
  "geometry_type" INTEGER NOT NULL DEFAULT 0,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "source_shape_type" INTEGER NOT NULL DEFAULT 0,
  "usage_raw" TEXT NOT NULL DEFAULT '',
  "origin_x_mm" INTEGER NOT NULL DEFAULT 0,
  "origin_y_mm" INTEGER NOT NULL DEFAULT 0,
  "is_filled" INTEGER NOT NULL DEFAULT 0,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "is_highlighted" INTEGER NOT NULL DEFAULT 0,
  "width_mm" INTEGER NOT NULL DEFAULT 0,
  "height_mm" INTEGER NOT NULL DEFAULT 0,
  "diameter_mm" INTEGER NOT NULL DEFAULT 0,
  "corner_radius_mm" INTEGER NOT NULL DEFAULT 0,
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "polygon_side_count" INTEGER NOT NULL DEFAULT 0,
  "dash_style" TEXT NOT NULL DEFAULT '',
  "corner_usage" TEXT NOT NULL DEFAULT '',
  "raw_geom_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: area_figure_contour
-- 非导电区域轮廓(area_figure_contour)。
CREATE TABLE "area_figure_contour" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "area_figure_id" INTEGER NOT NULL DEFAULT -1,
  "contour_type" INTEGER NOT NULL DEFAULT 1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: area_figure_segment
-- 非导电区域轮廓段(area_figure_segment)。
CREATE TABLE "area_figure_segment" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "contour_id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "segment_type" INTEGER NOT NULL DEFAULT 1,
  "x1" INTEGER NOT NULL DEFAULT 0,
  "y1" INTEGER NOT NULL DEFAULT 0,
  "x2" INTEGER NOT NULL DEFAULT 0,
  "y2" INTEGER NOT NULL DEFAULT 0,
  "cx" INTEGER NOT NULL DEFAULT 0,
  "cy" INTEGER NOT NULL DEFAULT 0,
  "radius" INTEGER NOT NULL DEFAULT 0,
  "clockwise" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: ComponentAttribute (component_attribute)
-- 元件属性(component_attribute)。
CREATE TABLE "component_attribute" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "attrScope" TEXT DEFAULT '',
  "attrName" TEXT DEFAULT '',
  "attrValue" TEXT DEFAULT '',
  "rawPair" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: component_def
-- 器件 3D 贴装定义(component_def)：STEP 与相对封装参考点的 Altium MODEL 变换。
CREATE TABLE "component_def" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "name" TEXT NOT NULL DEFAULT '',
  "rx" REAL NOT NULL DEFAULT 0.0,
  "ry" REAL NOT NULL DEFAULT 0.0,
  "rz" REAL NOT NULL DEFAULT 0.0,
  "dx" REAL NOT NULL DEFAULT 0.0,
  "dy" REAL NOT NULL DEFAULT 0.0,
  "dz" REAL NOT NULL DEFAULT 0.0,
  "standoff" REAL NOT NULL DEFAULT 0.0,
  "has_standoff" INTEGER NOT NULL DEFAULT 0,
  "seatZ" REAL NOT NULL DEFAULT 0.0,
  "step" BLOB DEFAULT NULL
);

-- [Tables] Added table: component_instance
-- 元件实例(component_instance)。
CREATE TABLE "component_instance" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "refdes" TEXT NOT NULL DEFAULT '',
  "instance_name" TEXT NOT NULL DEFAULT '',
  "package_name" TEXT NOT NULL DEFAULT '',
  "symbol_def_id" INTEGER NOT NULL DEFAULT -1,
  "com_def_id" INTEGER NOT NULL DEFAULT -1,
  "x_mm" INTEGER NOT NULL DEFAULT 0,
  "y_mm" INTEGER NOT NULL DEFAULT 0,
  "angle_deg" REAL NOT NULL DEFAULT 0.0,
  "is_mirrored" INTEGER NOT NULL DEFAULT 0,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "placed_flag" INTEGER NOT NULL DEFAULT 0,
  "highlight_flag" INTEGER NOT NULL DEFAULT 0,
  "custom_attr_raw" TEXT NOT NULL DEFAULT '',
  "group_id" INTEGER NOT NULL DEFAULT -1,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: component_pin
-- 元件实例引脚(component_pin)。
CREATE TABLE "component_pin" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "symbol_pin_def_id" INTEGER NOT NULL DEFAULT -1,
  "net_id" INTEGER NOT NULL DEFAULT -1,
  "abs_x_mm" INTEGER NOT NULL DEFAULT 0,
  "abs_y_mm" INTEGER NOT NULL DEFAULT 0,
  "layer_from_id" INTEGER NOT NULL DEFAULT -1,
  "layer_to_id" INTEGER NOT NULL DEFAULT -1,
  "is_mechanical" INTEGER NOT NULL DEFAULT 0,
  "is_test_point" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: ConnectivityEdge (connectivity_edge)
-- 连通边(connectivity_edge)。
CREATE TABLE "connectivity_edge" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layerId" INTEGER DEFAULT -1,
  "srcType" INTEGER DEFAULT 0,
  "dstType" INTEGER DEFAULT 0,
  "contactType" INTEGER DEFAULT 0,
  "xMm" TEXT DEFAULT '0',
  "yMm" TEXT DEFAULT '0',
  "rawSource" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_diff_pair
-- 差分对表(constraintdiffpair)。
CREATE TABLE "constraint_diff_pair" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "member" TEXT NOT NULL DEFAULT '',
  "diffnetspace" TEXT NOT NULL DEFAULT '',
  "samenetspace" TEXT NOT NULL DEFAULT '',
  "difftrackwidthrule" TEXT NOT NULL DEFAULT '',
  "defaultvia" TEXT NOT NULL DEFAULT '',
  "maxuncoupledlength" REAL NOT NULL DEFAULT 0.0,
  "statictolerance" REAL NOT NULL DEFAULT 0.0,
  "dynamicmaxlength" REAL NOT NULL DEFAULT 0.0,
  "dynamictolerance" REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_match_group
-- 匹配组表(constraintmatchgroup)。
CREATE TABLE "constraint_match_group" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "member" TEXT NOT NULL DEFAULT '',
  "relativedelay" REAL NOT NULL DEFAULT 0.0,
  "baseline" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_net
-- 约束网络表(constraintnet)。
CREATE TABLE "constraint_net" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "netname" TEXT NOT NULL DEFAULT '',
  "diffnetspace" TEXT NOT NULL DEFAULT '',
  "samenetspace" TEXT NOT NULL DEFAULT '',
  "widthrule" TEXT NOT NULL DEFAULT '',
  "defaultvia" TEXT NOT NULL DEFAULT '',
  "type" TEXT NOT NULL DEFAULT '',
  "netclass" TEXT NOT NULL DEFAULT '',
  "diffpair" TEXT NOT NULL DEFAULT '',
  "netgroup" TEXT NOT NULL DEFAULT '',
  "matchgroup" TEXT NOT NULL DEFAULT '',
  "voltage" REAL NOT NULL DEFAULT 0.0,
  "requiredtestpoint" REAL NOT NULL DEFAULT 0.0,
  "backdrillmaxpthstub" REAL NOT NULL DEFAULT 0.0,
  "rats" INTEGER NOT NULL DEFAULT 0,
  "topology" TEXT NOT NULL DEFAULT '',
  "maxstublength" TEXT NOT NULL DEFAULT '',
  "viacount" TEXT NOT NULL DEFAULT '',
  "targetimpedence" REAL NOT NULL DEFAULT 0.0,
  "pinpairsmode" REAL NOT NULL DEFAULT 0.0,
  "pin1delay" REAL NOT NULL DEFAULT 0.0,
  "pin2delay" REAL NOT NULL DEFAULT 0.0,
  "minpropdelay" REAL NOT NULL DEFAULT 0.0,
  "maxpropdelay" REAL NOT NULL DEFAULT 0.0,
  "pinpairminpropdelay" REAL NOT NULL DEFAULT 0.0,
  "pinpairmaxpropdelay" REAL NOT NULL DEFAULT 0.0,
  "mintotaletchlength" REAL NOT NULL DEFAULT 0.0,
  "maxtotaletchlength" REAL NOT NULL DEFAULT 0.0,
  "color" INTEGER NOT NULL DEFAULT 0,
  "colorvalid" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_net_class
-- 网络类表(constraintnetclass)。
CREATE TABLE "constraint_net_class" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "member" TEXT NOT NULL DEFAULT '',
  "diffnetspace" TEXT NOT NULL DEFAULT '',
  "samenetspace" TEXT NOT NULL DEFAULT '',
  "widthrule" TEXT NOT NULL DEFAULT '',
  "defaultvia" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_net_class_class
-- 网络类对照表(constraintnetclassclass)。
CREATE TABLE "constraint_net_class_class" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "netclass1" TEXT NOT NULL DEFAULT '',
  "netclass2" TEXT NOT NULL DEFAULT '',
  "value" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_net_group
-- 网络组表(constraintnetgroup)。
CREATE TABLE "constraint_net_group" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "member" TEXT NOT NULL DEFAULT '',
  "diffnetspace" TEXT NOT NULL DEFAULT '',
  "samenetspace" TEXT NOT NULL DEFAULT '',
  "widthrule" TEXT NOT NULL DEFAULT '',
  "defaultvia" TEXT NOT NULL DEFAULT '',
  "type" TEXT NOT NULL DEFAULT '',
  "voltage" REAL NOT NULL DEFAULT 0.0,
  "requiredtestpoint" REAL NOT NULL DEFAULT 0.0,
  "backdrillmaxpthstub" REAL NOT NULL DEFAULT 0.0,
  "topology" REAL NOT NULL DEFAULT 0.0,
  "maxstublength" REAL NOT NULL DEFAULT 0.0,
  "viacount" REAL NOT NULL DEFAULT 0.0,
  "targetimpedence" REAL NOT NULL DEFAULT 0.0,
  "pinpairsmode" REAL NOT NULL DEFAULT 0.0,
  "pin1delay" REAL NOT NULL DEFAULT 0.0,
  "pin2delay" REAL NOT NULL DEFAULT 0.0,
  "minpropdelay" REAL NOT NULL DEFAULT 0.0,
  "maxpropdelay" REAL NOT NULL DEFAULT 0.0,
  "mintotaletchlength" REAL NOT NULL DEFAULT 0.0,
  "maxtotaletchlength" REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: constraint_pin_pair
-- 引脚对表(constraintpinpair)。
CREATE TABLE "constraint_pin_pair" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "pinpair" TEXT NOT NULL DEFAULT '',
  "netid" INTEGER NOT NULL DEFAULT -1,
  "minpropdelay" REAL NOT NULL DEFAULT 0.0,
  "maxpropdelay" REAL NOT NULL DEFAULT 0.0,
  "matchGroup" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: copper_pour
-- 铜皮主对象(copper_pour)。
CREATE TABLE "copper_pour" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "owner_type" INTEGER NOT NULL DEFAULT 0,
  "obj_type" INTEGER NOT NULL DEFAULT 0,
  "shape_type" INTEGER NOT NULL DEFAULT 0,
  "figure_name" TEXT NOT NULL DEFAULT '',
  "geometry_type" INTEGER NOT NULL DEFAULT 0,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "net_id" INTEGER NOT NULL DEFAULT -1,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "is_highlighted" INTEGER NOT NULL DEFAULT 0,
  "min_x" INTEGER NOT NULL DEFAULT 0,
  "min_y" INTEGER NOT NULL DEFAULT 0,
  "max_x" INTEGER NOT NULL DEFAULT 0,
  "max_y" INTEGER NOT NULL DEFAULT 0,
  "is_teardrop" INTEGER NOT NULL DEFAULT 0,
  "properties_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: copper_pour_contour
-- 铜皮轮廓(copper_pour_contour)。
CREATE TABLE "copper_pour_contour" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "region_id" INTEGER NOT NULL DEFAULT -1,
  "contour_type" INTEGER NOT NULL DEFAULT 1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "idx_copper_contour_region" ON "copper_pour_contour" ("region_id", "seq_no");

-- [Tables] Added table: CopperPourGeometry (copper_pour_geometry)
-- 铜皮几何版本(copper_pour_geometry)。
CREATE TABLE "copper_pour_geometry" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "pour_id" INTEGER NOT NULL DEFAULT -1,
  "geom_role" TEXT NOT NULL DEFAULT '',
  "source_rev" INTEGER NOT NULL DEFAULT 1,
  "generation" INTEGER NOT NULL DEFAULT 0,
  "fill_state" INTEGER NOT NULL DEFAULT 0,
  "options_hash" TEXT NOT NULL DEFAULT '',
  "diagnostic" TEXT NOT NULL DEFAULT '',
  "origin" TEXT NOT NULL DEFAULT '',
  "precision_data" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "uq_copper_geom_role" ON "copper_pour_geometry" ("pour_id", "geom_role");

-- [Tables] Added table: copper_pour_region
-- 铜皮连通区域(copper_pour_region)。
CREATE TABLE "copper_pour_region" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "geometry_id" INTEGER NOT NULL DEFAULT -1,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "idx_copper_region_geom" ON "copper_pour_region" ("geometry_id", "seq_no");

-- [Tables] Added table: copper_pour_segment
-- 铜皮轮廓段(copper_pour_segment)。
CREATE TABLE "copper_pour_segment" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "contour_id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "segment_type" INTEGER NOT NULL DEFAULT 1,
  "x1" INTEGER NOT NULL DEFAULT 0,
  "y1" INTEGER NOT NULL DEFAULT 0,
  "x2" INTEGER NOT NULL DEFAULT 0,
  "y2" INTEGER NOT NULL DEFAULT 0,
  "cx" INTEGER DEFAULT NULL,
  "cy" INTEGER DEFAULT NULL,
  "radius" INTEGER DEFAULT NULL,
  "sweep_angle_deg" REAL DEFAULT NULL,
  "extra_json" TEXT DEFAULT NULL,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "idx_copper_segment_contour" ON "copper_pour_segment" ("contour_id", "seq_no");

-- [Tables] Added table: definitions
-- 通用定义表, 用于统一存储 PCB 设计中各类\"可复用定义/模板\"——它是系统中所有\"定义型实体\"的公共容器。与 objects 表存储\"实例\"不同，definitions 表存储的是\"模板/蓝图\"，被 objects.definition_id 引用。
CREATE TABLE "definitions" (
  "id" TEXT NOT NULL DEFAULT '',
  "kind" TEXT NOT NULL DEFAULT '',
  "revision" INTEGER NOT NULL DEFAULT 0,
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: Design (design)
-- 设计/板级主表(design)。
CREATE TABLE "design" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "designName" TEXT DEFAULT '',
  "unitName" TEXT DEFAULT '',
  "sourceFile" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: DesignruleBBVia (designrule_bb_via)
-- 层定义(DesignruleBBVia)。
CREATE TABLE "designrule_bb_via" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "padstack_name" TEXT NOT NULL DEFAULT '',
  "start" INTEGER NOT NULL DEFAULT 0,
  "end" INTEGER NOT NULL DEFAULT 0
);

-- [Tables] Added table: designrule_diff_track_width
-- 差分线宽规则表(DesignruleDiffTrackWidth)。
CREATE TABLE "designrule_diff_track_width" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer" INTEGER NOT NULL DEFAULT 0,
  "widthrulename" TEXT NOT NULL DEFAULT '',
  "defaultwidth" REAL NOT NULL DEFAULT 0.2,
  "minwidth" REAL NOT NULL DEFAULT 0.15,
  "maxwidth" REAL NOT NULL DEFAULT -1.0,
  "neckwidth" REAL NOT NULL DEFAULT -1.0,
  "defaultgap" REAL NOT NULL DEFAULT 0.1,
  "mingap" REAL NOT NULL DEFAULT 0.1,
  "charz" REAL NOT NULL DEFAULT 75.0,
  "neckgap" REAL NOT NULL DEFAULT 0.1,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: designrule_space
-- 层定义(designrulespace)。
CREATE TABLE "designrule_space" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "object1" INTEGER NOT NULL DEFAULT 0,
  "object2" INTEGER NOT NULL DEFAULT 0,
  "space" REAL NOT NULL DEFAULT 0.2,
  "layer" INTEGER NOT NULL DEFAULT 0,
  "rulename" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: designrule_track_width
-- 线宽规则表(DesignruleTrackWidth)。
CREATE TABLE "designrule_track_width" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer" INTEGER NOT NULL DEFAULT 0,
  "widthrulename" TEXT NOT NULL DEFAULT '',
  "defaultwidth" REAL NOT NULL DEFAULT 0.2,
  "minwidth" REAL NOT NULL DEFAULT 0.15,
  "maxwidth" REAL NOT NULL DEFAULT -1.0,
  "neckwidth" REAL NOT NULL DEFAULT -1.0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: designrule_via
-- 层定义(DesignruleVia)。
CREATE TABLE "designrule_via" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "padstackname" TEXT NOT NULL DEFAULT '',
  "isvia" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: designrule_via_space
-- 层定义(DesignruleViaSpace)。
CREATE TABLE "designrule_via_space" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "padstack1" TEXT NOT NULL DEFAULT '',
  "padstack2" TEXT NOT NULL DEFAULT '',
  "clearance" REAL NOT NULL DEFAULT 0.2,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: drill_geometry
-- 钻孔几何(drill_geometry)。
CREATE TABLE "drill_geometry" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "drill_name" TEXT NOT NULL DEFAULT '',
  "drill_type" INTEGER NOT NULL DEFAULT 0,
  "shape_name" TEXT NOT NULL DEFAULT '',
  "diameter_mm" INTEGER NOT NULL DEFAULT 0,
  "slot_width_mm" INTEGER NOT NULL DEFAULT 0,
  "slot_height_mm" INTEGER NOT NULL DEFAULT 0,
  "positive_tolerance" INTEGER NOT NULL DEFAULT 0,
  "negative_rolerance" INTEGER NOT NULL DEFAULT 0,
  "tool_size" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: global
-- 层定义(global)。
CREATE TABLE "global" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "key" TEXT NOT NULL DEFAULT '',
  "value" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: graphic_label
-- 图形文本标签(graphic_label)。
CREATE TABLE "graphic_label" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "origin_x_mm" INTEGER NOT NULL DEFAULT 0,
  "origin_y_mm" INTEGER NOT NULL DEFAULT 0,
  "font_family" TEXT NOT NULL DEFAULT '',
  "font_type" TEXT NOT NULL DEFAULT '',
  "text_kind" INTEGER NOT NULL DEFAULT 0,
  "stroke_font" TEXT NOT NULL DEFAULT '',
  "font_id" INTEGER DEFAULT -1,
  "stroke_width_mm" INTEGER NOT NULL DEFAULT 0,
  "is_use_ttfonts" INTEGER NOT NULL DEFAULT 0,
  "is_designator" INTEGER NOT NULL DEFAULT 0,
  "is_comment" INTEGER NOT NULL DEFAULT 0,
  "font_size_mm" INTEGER NOT NULL DEFAULT 0,
  "text_width_mm" INTEGER NOT NULL DEFAULT 0,
  "text_height_mm" INTEGER NOT NULL DEFAULT 0,
  "line_gap" INTEGER NOT NULL DEFAULT 0,
  "text_align" TEXT NOT NULL DEFAULT '',
  "text_baseline" TEXT NOT NULL DEFAULT '',
  "origin_type" TEXT NOT NULL DEFAULT '',
  "orientation" TEXT NOT NULL DEFAULT '',
  "text" TEXT NOT NULL DEFAULT '',
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "is_mirrored" INTEGER NOT NULL DEFAULT 0,
  "is_bold" INTEGER NOT NULL DEFAULT 0,
  "is_italic" INTEGER NOT NULL DEFAULT 0,
  "is_inverted" INTEGER NOT NULL DEFAULT 0,
  "is_inverted_rect" INTEGER NOT NULL DEFAULT 0,
  "is_special_deal" INTEGER NOT NULL DEFAULT 0,
  "box_left_mm" INTEGER NOT NULL DEFAULT 0,
  "box_bottom_mm" INTEGER NOT NULL DEFAULT 0,
  "box_width_mm" INTEGER NOT NULL DEFAULT 0,
  "box_height_mm" INTEGER NOT NULL DEFAULT 0,
  "is_mult_line" INTEGER NOT NULL DEFAULT 0,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "properties_json" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: graphic_object
-- 图形对象(graphic_object)。
CREATE TABLE "graphic_object" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "owner_type" INTEGER NOT NULL DEFAULT 0,
  "obj_type" INTEGER NOT NULL DEFAULT 0,
  "obj_name" TEXT NOT NULL DEFAULT '',
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "parent_name" TEXT NOT NULL DEFAULT '',
  "net_name" TEXT NOT NULL DEFAULT '',
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "is_highlighted" INTEGER NOT NULL DEFAULT 0,
  "geom_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: graphic_path
-- 非导体图形路径(graphic_path)。
CREATE TABLE "graphic_path" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "source_shape_type" INTEGER NOT NULL DEFAULT 0,
  "usage_raw" TEXT NOT NULL DEFAULT '',
  "origin_x_mm" INTEGER NOT NULL DEFAULT 0,
  "origin_y_mm" INTEGER NOT NULL DEFAULT 0,
  "width_mm" INTEGER NOT NULL DEFAULT 0,
  "height_mm" INTEGER NOT NULL DEFAULT 0,
  "line_width_mm" INTEGER NOT NULL DEFAULT 0,
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "corner_radius_mm" INTEGER NOT NULL DEFAULT 0,
  "dash_style" TEXT NOT NULL DEFAULT '',
  "corner_usage" TEXT NOT NULL DEFAULT '',
  "is_closed" INTEGER NOT NULL DEFAULT 0,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "raw_geom_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: graphic_path_segment
-- 非导体图形路径段(graphic_path_segment)。
CREATE TABLE "graphic_path_segment" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "graphic_path_id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "segment_type" INTEGER NOT NULL DEFAULT 1,
  "x1_mm" INTEGER NOT NULL DEFAULT 0,
  "y1_mm" INTEGER NOT NULL DEFAULT 0,
  "x2_mm" INTEGER NOT NULL DEFAULT 0,
  "y2_mm" INTEGER NOT NULL DEFAULT 0,
  "cx_mm" INTEGER NOT NULL DEFAULT 0,
  "cy_mm" INTEGER NOT NULL DEFAULT 0,
  "radius_mm" INTEGER NOT NULL DEFAULT 0,
  "clockwise" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: GraphicBarcode (graphic_barcode)
-- 条形码/二维码图形(graphic_barcode)。
CREATE TABLE "graphic_barcode" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layerId" INTEGER DEFAULT -1,
  "originXMm" INTEGER DEFAULT 0,
  "originYMm" INTEGER DEFAULT 0,
  "markKind" INTEGER DEFAULT 0,
  "barcodeType" INTEGER DEFAULT 0,
  "barcodeName" TEXT DEFAULT '',
  "content" TEXT DEFAULT '',
  "textHeightMm" INTEGER DEFAULT 0,
  "codeHeightMm" INTEGER DEFAULT 0,
  "areaWidthMm" INTEGER DEFAULT 0,
  "areaHeightMm" INTEGER DEFAULT 0,
  "isInverted" INTEGER DEFAULT 0,
  "showText" INTEGER DEFAULT 1,
  "rotationDeg" REAL DEFAULT 0.0,
  "isMirrored" INTEGER DEFAULT 0,
  "fontFamily" TEXT DEFAULT '',
  "paramsJson" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: layer
-- 层定义(layer)。
CREATE TABLE "layer" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "cad_layer_name" TEXT NOT NULL DEFAULT '',
  "logical_layer_name" TEXT NOT NULL DEFAULT '',
  "layer_group" TEXT NOT NULL DEFAULT '',
  "is_conductor" INTEGER NOT NULL DEFAULT 0,
  "conductor_index" INTEGER NOT NULL DEFAULT 0,
  "is_visible" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: layer_configuration
-- 层定义(layer)。
CREATE TABLE "layer_configuration" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "mode" INTEGER NOT NULL DEFAULT 2,
  "last_mode" INTEGER NOT NULL DEFAULT 0,
  "angle" INTEGER NOT NULL DEFAULT 0,
  "pitch" INTEGER NOT NULL DEFAULT 5,
  "width" INTEGER NOT NULL DEFAULT 1,
  "outline" INTEGER NOT NULL DEFAULT 2,
  "r" INTEGER NOT NULL DEFAULT 255,
  "g" INTEGER NOT NULL DEFAULT 255,
  "b" INTEGER NOT NULL DEFAULT 255,
  "a" INTEGER NOT NULL DEFAULT 255,
  "selected" INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: layer_stack
-- 层叠层序明细(layer_stack)。
CREATE TABLE "layer_stack" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "template_id" INTEGER NOT NULL DEFAULT -1,
  "ordinal" INTEGER NOT NULL DEFAULT 0,
  "page_name" TEXT DEFAULT '',
  "layer_name" TEXT DEFAULT '',
  "system_id" TEXT DEFAULT '',
  "layer_type" TEXT DEFAULT '',
  "function_name" TEXT DEFAULT '',
  "fpc_layer" TEXT DEFAULT '',
  "thickness" TEXT DEFAULT '',
  "material" TEXT DEFAULT '',
  "conductivity" TEXT DEFAULT '',
  "dielectric" TEXT DEFAULT '',
  "loss_tangent" TEXT DEFAULT '',
  "pin_suppressed" INTEGER DEFAULT 0,
  "via_suppressed" INTEGER DEFAULT 0,
  "plot_negative" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: layer_stack_material
-- 层叠模板材料页明细。
CREATE TABLE "layer_stack_material" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "template_id" INTEGER NOT NULL DEFAULT -1,
  "ordinal" INTEGER NOT NULL DEFAULT 0,
  "name" TEXT NOT NULL DEFAULT '',
  "material" TEXT NOT NULL DEFAULT '',
  "function_name" TEXT NOT NULL DEFAULT '',
  "thickness" TEXT NOT NULL DEFAULT '',
  "tolerance_add" TEXT NOT NULL DEFAULT '',
  "tolerance_sub" TEXT NOT NULL DEFAULT '',
  "weight" TEXT NOT NULL DEFAULT '',
  "conductivity" TEXT NOT NULL DEFAULT '',
  "dielectric" TEXT NOT NULL DEFAULT '',
  "loss" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: layer_stack_template
-- 层叠模板主记录。一个 XML 模板对应一条记录。
CREATE TABLE "layer_stack_template" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "template_key" TEXT NOT NULL DEFAULT '',
  "conductor_count" INTEGER NOT NULL DEFAULT 0,
  "fpc_enabled" INTEGER NOT NULL DEFAULT 0,
  "is_current" INTEGER NOT NULL DEFAULT 0,
  "ordinal" INTEGER NOT NULL DEFAULT 0,
  "updated_at" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: manufacturing_definitions
-- 制造定义表, 用于存储 PCB 制造/生产相关的工艺参数定义。
CREATE TABLE "manufacturing_definitions" (
  "id" TEXT NOT NULL DEFAULT '',
  "kind" TEXT NOT NULL DEFAULT '',
  "revision" INTEGER NOT NULL DEFAULT 0,
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: net_classes
-- 网络类（Net Class）定义表, 用于存储 PCB 设计中\"网络类\"的定义信息。
CREATE TABLE "net_classes" (
  "id" TEXT NOT NULL DEFAULT '',
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: netlist
-- 网表连接明细(netlist)。
CREATE TABLE "netlist" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "net_name" TEXT NOT NULL DEFAULT '',
  "comp_name" TEXT NOT NULL DEFAULT '',
  "package_name" TEXT NOT NULL DEFAULT '',
  "pin_num" TEXT NOT NULL DEFAULT '',
  "pin_name" TEXT NOT NULL DEFAULT '',
  "footprint" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: NetNode (net_node)
-- 网络节点/锚点(net_node)。
CREATE TABLE "net_node" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "nodeType" INTEGER DEFAULT 0,
  "refdes" TEXT DEFAULT '',
  "pinNumber" TEXT DEFAULT '',
  "layerId" INTEGER DEFAULT -1,
  "xMm" TEXT DEFAULT '0',
  "yMm" TEXT DEFAULT '0',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: object_node
-- 对象父子节点表(object_node)。
CREATE TABLE "object_node" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "object_id" INTEGER NOT NULL DEFAULT -1,
  "parent_node_id" INTEGER DEFAULT 0,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: objects
-- 通用对象表,统一存储 PCB 板上的所有物理/逻辑对象（如焊盘、走线、过孔、铜皮、元件、丝印文字、标注等）.
CREATE TABLE "objects" (
  "id" TEXT NOT NULL DEFAULT '',
  "kind" TEXT NOT NULL DEFAULT '',
  "revision" INTEGER NOT NULL DEFAULT 0,
  "layer_id" TEXT DEFAULT '',
  "net_id" TEXT DEFAULT '',
  "owner_id" TEXT DEFAULT '',
  "definition_id" TEXT DEFAULT '',
  "flags" INTEGER NOT NULL DEFAULT 0,
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "header_blob" BLOB DEFAULT NULL,
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: pad_geometry
-- pad 图形(pad_geometry)。
CREATE TABLE "pad_geometry" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer_scope" TEXT NOT NULL DEFAULT '',
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "pad_use_type" INTEGER NOT NULL DEFAULT 0,
  "figure_name" TEXT NOT NULL DEFAULT '',
  "geometry_type" INTEGER NOT NULL DEFAULT 0,
  "shape_class" TEXT NOT NULL DEFAULT '',
  "width_mm" INTEGER NOT NULL DEFAULT 0,
  "height_mm" INTEGER NOT NULL DEFAULT 0,
  "diameter_mm" INTEGER NOT NULL DEFAULT 0,
  "corner_radius_mm" INTEGER NOT NULL DEFAULT 0,
  "polygon_side_count" INTEGER NOT NULL DEFAULT 0,
  "offset_x_mm" INTEGER NOT NULL DEFAULT 0,
  "offset_y_mm" INTEGER NOT NULL DEFAULT 0,
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "raw_geom_json" TEXT NOT NULL DEFAULT '',
  "raw_vx_item" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: padstack_def
-- padstack 定义(padstack_def)。
CREATE TABLE "padstack_def" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "padstack_name" TEXT NOT NULL DEFAULT '',
  "definition_key" TEXT NOT NULL DEFAULT '',
  "fpt_id" TEXT NOT NULL DEFAULT '',
  "version_major" INTEGER NOT NULL DEFAULT 0,
  "version_minor" INTEGER NOT NULL DEFAULT 0,
  "signature_content" TEXT NOT NULL DEFAULT '',
  "unit_name" TEXT NOT NULL DEFAULT '',
  "object_type" INTEGER NOT NULL DEFAULT 0,
  "usage_raw" TEXT NOT NULL DEFAULT '',
  "drill_type" INTEGER NOT NULL DEFAULT 0,
  "plating" INTEGER NOT NULL DEFAULT 0,
  "drill_layer_name" TEXT NOT NULL DEFAULT '',
  "layer_from_id" INTEGER NOT NULL DEFAULT -1,
  "layer_to_id" INTEGER NOT NULL DEFAULT -1,
  "suppress_ui_pads" INTEGER NOT NULL DEFAULT 0,
  "number" TEXT NOT NULL DEFAULT '',
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "hole_rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "raw_definition" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: project_meta
-- 项目元数据表, 采用经典的 Key-Value（键值对） 存储模式，用于存储 PCB 项目的全局配置与属性信息。
CREATE TABLE "project_meta" (
  "key" TEXT NOT NULL DEFAULT '',
  "value" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("key")
);

-- [Tables] Added table: Rat (rat)
-- 飞线表(rat)。
CREATE TABLE "rat" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "netId" INTEGER DEFAULT -1,
  "x1Mm" REAL DEFAULT 0.0,
  "y1Mm" REAL DEFAULT 0.0,
  "x2Mm" REAL DEFAULT 0.0,
  "y2Mm" REAL DEFAULT 0.0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: relations
-- 实体关系表,用于描述 PCB 设计中各类实体之间的关联关系（如走线连接焊盘、元件包含引脚等).
CREATE TABLE "relations" (
  "ordinal" INTEGER NOT NULL DEFAULT -1,
  "source_id" TEXT NOT NULL DEFAULT '',
  "target_id" TEXT NOT NULL DEFAULT '',
  "kind" INTEGER NOT NULL DEFAULT 0,
  "role" TEXT DEFAULT '',
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("ordinal")
);

-- [Tables] Added table: render_feature_projection_cache
-- 渲染特征投影缓存表,用于缓存某个\"特征（feature）\"对应的\"渲染投影（render projection）\"数据.
CREATE TABLE "render_feature_projection_cache" (
  "feature_id" TEXT NOT NULL DEFAULT '',
  "object_kind" TEXT NOT NULL DEFAULT '',
  "object_revision" INTEGER NOT NULL DEFAULT 0,
  "cache_version" INTEGER NOT NULL DEFAULT 0,
  "payload_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("feature_id")
);

-- [Tables] Added table: rules
-- 设计规则表, 用于存储 PCB 设计中的各类约束规则（如线宽规则、间距规则、过孔规则、DRC 检查规则等）。
CREATE TABLE "rules" (
  "id" TEXT NOT NULL DEFAULT '',
  "revision" INTEGER NOT NULL DEFAULT 0,
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: signal_definitions
-- 信号定义表, 用于存储 PCB 设计中各类信号的元信息与参数配置（如电源信号、时钟信号、差分对、模拟信号等）。
CREATE TABLE "signal_definitions" (
  "id" TEXT NOT NULL DEFAULT '',
  "kind" TEXT NOT NULL DEFAULT '',
  "revision" INTEGER NOT NULL DEFAULT 0,
  "payload_version" INTEGER NOT NULL DEFAULT 0,
  "payload_codec" TEXT NOT NULL DEFAULT '',
  "data_blob" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: symbol_def
-- 封装定义(symbol_def)。
CREATE TABLE "symbol_def" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "footprint_name" TEXT NOT NULL DEFAULT '',
  "package_name" TEXT NOT NULL DEFAULT '',
  "definition_key" TEXT NOT NULL DEFAULT '',
  "fpt_id" TEXT NOT NULL DEFAULT '',
  "version_major" INTEGER NOT NULL DEFAULT 0,
  "version_minor" INTEGER NOT NULL DEFAULT 0,
  "is_test_point" INTEGER NOT NULL DEFAULT 0,
  "bbox_min_x" INTEGER NOT NULL DEFAULT 0,
  "bbox_min_y" INTEGER NOT NULL DEFAULT 0,
  "bbox_max_x" INTEGER NOT NULL DEFAULT 0,
  "bbox_max_y" INTEGER NOT NULL DEFAULT 0,
  "pin_objs_raw" TEXT NOT NULL DEFAULT '',
  "raw_definition" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: trace_path
-- 走线路径头(trace_path)。
CREATE TABLE "trace_path" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "net_id" INTEGER NOT NULL DEFAULT -1,
  "branch_key" TEXT NOT NULL DEFAULT '',
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "width_mm" INTEGER NOT NULL DEFAULT 0,
  "is_etch" INTEGER NOT NULL DEFAULT 0,
  "is_fixed" INTEGER NOT NULL DEFAULT 0,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "is_read_only" INTEGER NOT NULL DEFAULT 0,
  "segment_count" INTEGER NOT NULL DEFAULT 0,
  "x1_mm" INTEGER NOT NULL DEFAULT 0,
  "y1_mm" INTEGER NOT NULL DEFAULT 0,
  "x2_mm" INTEGER NOT NULL DEFAULT 0,
  "y2_mm" INTEGER NOT NULL DEFAULT 0,
  "prop_raw" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: symbol_pin_def
-- 封装定义层引脚(symbol_pin_def)。
CREATE TABLE "symbol_pin_def" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "padstack_def_id" INTEGER NOT NULL DEFAULT -1,
  "pin_number" TEXT NOT NULL DEFAULT '',
  "pin_name" TEXT NOT NULL DEFAULT '',
  "loc_x_mm" INTEGER NOT NULL DEFAULT 0,
  "loc_y_mm" INTEGER NOT NULL DEFAULT 0,
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "offset_x_mm" INTEGER NOT NULL DEFAULT 0,
  "offset_y_mm" INTEGER NOT NULL DEFAULT 0,
  "is_mirrored" INTEGER NOT NULL DEFAULT 0,
  "is_mechanical" INTEGER NOT NULL DEFAULT 0,
  "padstack_object_type" INTEGER NOT NULL DEFAULT 0,
  "raw_pin_obj" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: TracePathConnection (trace_path_connection)
-- 走线路径连接摘要(trace_path_connection)。
CREATE TABLE "trace_path_connection" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "connType" INTEGER DEFAULT 0,
  "connCount" INTEGER DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: TracePathEndpoint (trace_path_endpoint)
-- 走线路径端点(trace_path_endpoint)。
CREATE TABLE "trace_path_endpoint" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "endpointRole" TEXT DEFAULT '',
  "targetType" INTEGER DEFAULT 0,
  "xMm" TEXT DEFAULT '0',
  "yMm" TEXT DEFAULT '0',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: trace_segment
-- 走线段(trace_segment)。
CREATE TABLE "trace_segment" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "segment_type" INTEGER NOT NULL DEFAULT 1,
  "x1_mm" INTEGER NOT NULL DEFAULT 0,
  "y1_mm" INTEGER NOT NULL DEFAULT 0,
  "x2_mm" INTEGER NOT NULL DEFAULT 0,
  "y2_mm" INTEGER NOT NULL DEFAULT 0,
  "width_mm" INTEGER NOT NULL DEFAULT 0,
  "cx_mm" INTEGER NOT NULL DEFAULT 0,
  "cy_mm" INTEGER NOT NULL DEFAULT 0,
  "radius_mm" INTEGER NOT NULL DEFAULT 0,
  "clockwise" INTEGER NOT NULL DEFAULT 0,
  "raw_geom_json" TEXT NOT NULL DEFAULT '',
  "analytic_arc" BLOB DEFAULT NULL,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: via
-- 通孔实例(via)。
CREATE TABLE "via" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "net_id" INTEGER NOT NULL DEFAULT -1,
  "padstackdef_id" INTEGER NOT NULL DEFAULT -1,
  "via_name" TEXT NOT NULL DEFAULT '',
  "x_mm" INTEGER NOT NULL DEFAULT 0,
  "y_mm" INTEGER NOT NULL DEFAULT 0,
  "rotation_deg" REAL NOT NULL DEFAULT 0.0,
  "mirror_type" INTEGER NOT NULL DEFAULT 0,
  "bbox_min_x" INTEGER NOT NULL DEFAULT 0,
  "bbox_min_y" INTEGER NOT NULL DEFAULT 0,
  "bbox_max_x" INTEGER NOT NULL DEFAULT 0,
  "bbox_max_y" INTEGER NOT NULL DEFAULT 0,
  "layer_from_id" INTEGER NOT NULL DEFAULT -1,
  "layer_to_id" INTEGER NOT NULL DEFAULT -1,
  "is_blind_buried" INTEGER NOT NULL DEFAULT 0,
  "is_fixed" INTEGER NOT NULL DEFAULT 0,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "is_mechanical" INTEGER NOT NULL DEFAULT 0,
  "is_test_point" INTEGER NOT NULL DEFAULT 0,
  "ismicro" INTEGER NOT NULL DEFAULT 0,
  "is_tented_top" INTEGER NOT NULL DEFAULT -1,
  "is_tented_bottom" INTEGER NOT NULL DEFAULT -1,
  "custom_attr_raw" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: view_configuration
-- 层定义(view)。
CREATE TABLE "view_configuration" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT NOT NULL DEFAULT '',
  "r" INTEGER NOT NULL DEFAULT 0,
  "g" INTEGER NOT NULL DEFAULT 0,
  "b" INTEGER NOT NULL DEFAULT 0,
  "a" INTEGER NOT NULL DEFAULT 255,
  "outline" INTEGER NOT NULL DEFAULT 0,
  "fill_mode" INTEGER NOT NULL DEFAULT 2,
  "fill_angle" INTEGER NOT NULL DEFAULT 0,
  "fill_pitch" INTEGER NOT NULL DEFAULT 5,
  "fill_width" INTEGER NOT NULL DEFAULT 1,
  "visibled" INTEGER NOT NULL DEFAULT 1,
  "color_valid" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: line_figure
-- 线形图形表, 用于存储 PCB 设计中由线段/多段线构成的二维几何图形——如板框轮廓、禁布区边界、铜皮边界、标注引线、自定义图形等。
CREATE TABLE "line_figure" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "figure_name" TEXT NOT NULL DEFAULT '',
  "layer_id" INTEGER NOT NULL DEFAULT -1,
  "origin_x_mm" INTEGER NOT NULL DEFAULT 0,
  "origin_y_mm" INTEGER NOT NULL DEFAULT 0,
  "width_mm" INTEGER NOT NULL DEFAULT 0,
  "height_mm" INTEGER NOT NULL DEFAULT 0,
  "line_width_mm" INTEGER NOT NULL DEFAULT 0,
  "is_closed" INTEGER NOT NULL DEFAULT 0,
  "is_locked" INTEGER NOT NULL DEFAULT 0,
  "raw_geom_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

-- [Tables] Added table: line_figure_segment
-- 线形图形段表, 是 line_figure 表的子表——用于将一条完整的线形图形拆解为多个几何段（Segment）来存储。每个段可以是直线段或圆弧段，通过 seq_no 排序后首尾相连，构成完整的几何路径。
CREATE TABLE "line_figure_segment" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "line_figure_id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "segment_type" INTEGER NOT NULL DEFAULT 1,
  "x1_mm" INTEGER NOT NULL DEFAULT 0,
  "y1_mm" INTEGER NOT NULL DEFAULT 0,
  "x2_mm" INTEGER NOT NULL DEFAULT 0,
  "y2_mm" INTEGER NOT NULL DEFAULT 0,
  "cx_mm" INTEGER NOT NULL DEFAULT 0,
  "cy_mm" INTEGER NOT NULL DEFAULT 0,
  "radius_mm" INTEGER NOT NULL DEFAULT 0,
  "clockwise" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IDX_line_figure_segment_line_figure_id_seq_no" ON "line_figure_segment" ("line_figure_id", "seq_no");

-- [Tables] Added table: project_font
-- 工程内嵌字体
CREATE TABLE "project_font" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "display_name" TEXT DEFAULT '',
  "family_name" TEXT DEFAULT '',
  "format" TEXT DEFAULT '',
  "content_sha256" TEXT NOT NULL DEFAULT '',
  "face_index" INTEGER NOT NULL DEFAULT 0,
  "font_local" INTEGER NOT NULL DEFAULT 0,
  "weight" INTEGER NOT NULL DEFAULT 0,
  "italic" INTEGER NOT NULL DEFAULT 0,
  "data_blob" BLOB NOT NULL DEFAULT X''
);

CREATE INDEX "UX_project_font_content_sha256_face_index" ON "project_font" ("content_sha256", "face_index");

-- [Tables] Added table: project_actived_scheme
-- 描述项目工程当前激活方案，对应actives/active，可通过偏好设置修改。
CREATE TABLE "project_actived_scheme" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "group_name" TEXT DEFAULT '',
  "scheme_name" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IDX_project_active_group_name" ON "project_actived_scheme" ("group_name");

-- [Tables] Added table: project_display_canvas
-- 描述工程的画布展示信息，对应原来的grid根属性。
CREATE TABLE "project_display_canvas" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "dot" INTEGER NOT NULL DEFAULT 0,
  "visible" INTEGER NOT NULL DEFAULT 1,
  "snap" INTEGER NOT NULL DEFAULT 1,
  "temp" INTEGER NOT NULL DEFAULT 0,
  "offset_x" REAL NOT NULL DEFAULT 0.0,
  "offset_y" REAL NOT NULL DEFAULT 0.0,
  "color" INTEGER NOT NULL DEFAULT 0,
  "library_dir" TEXT DEFAULT '',
  "update_time" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: project_library_pathes
-- 描述项目工程库路径信息， 对应fpDir/pdDir/ThreeDDir
CREATE TABLE "project_library_pathes" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "kind" TEXT NOT NULL DEFAULT '',
  "ordinal" INTEGER NOT NULL DEFAULT 0,
  "path" TEXT NOT NULL DEFAULT '',
  "enable" INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: project_options
-- 描述项目操作选项，对应用户级operation属性。
CREATE TABLE "project_options" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "name" TEXT DEFAULT '',
  "value" TEXT DEFAULT '',
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IDX_options_info_favorite_id_name" ON "project_options" ("name");

-- [Tables] Added table: project_supported_schemes
-- 描述项目支持的所有网格方案信息,允许用户通过偏好设置增删自定义网格方案。
CREATE TABLE "project_supported_schemes" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "group_name" TEXT NOT NULL DEFAULT '',
  "scheme_name" TEXT NOT NULL DEFAULT '',
  "step_x" REAL NOT NULL DEFAULT 0.0,
  "step_y" REAL NOT NULL DEFAULT 0.0,
  "count_x" INTEGER NOT NULL DEFAULT 0,
  "count_y" INTEGER NOT NULL DEFAULT 0,
  "ordinal" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IDX_project_scheme_group_name_scheme_name" ON "project_supported_schemes" ("group_name", "scheme_name");
CREATE INDEX "UX_project_scheme_group_name_ordinal" ON "project_supported_schemes" ("group_name", "ordinal");

-- [Tables] Added table: project_image
-- 工程内嵌图片资源：JPG/PNG
CREATE TABLE "project_image" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "display_name" TEXT NOT NULL DEFAULT '',
  "file_name" TEXT NOT NULL DEFAULT '',
  "format" TEXT NOT NULL DEFAULT '',
  "byte_size" INTEGER NOT NULL DEFAULT 0,
  "content_sha256" TEXT NOT NULL DEFAULT '',
  "pixel_width" INTEGER NOT NULL DEFAULT 0,
  "pixel_height" INTEGER NOT NULL DEFAULT 0,
  "data_blob" BLOB NOT NULL DEFAULT X'',
  "created_ms" INTEGER NOT NULL DEFAULT 0,
  "properties_json" TEXT NOT NULL DEFAULT ''
);

CREATE INDEX "UX_project_image_content_sha256" ON "project_image" ("content_sha256");
CREATE INDEX "UX_project_image_display_name" ON "project_image" ("display_name");

-- [Tables] Added table: graphic_image
-- 板上图片放置（丝印 / 用户层等
CREATE TABLE "graphic_image" (
  "id" INTEGER NOT NULL DEFAULT 0,
  "layer_id" INTEGER NOT NULL DEFAULT 0,
  "image_id" INTEGER NOT NULL DEFAULT 0,
  "origin_x_mm" INTEGER NOT NULL DEFAULT 0,
  "height_mm" INTEGER NOT NULL DEFAULT 0,
  "rotation_deg" INTEGER NOT NULL DEFAULT 0,
  "is_mirrored" INTEGER NOT NULL DEFAULT 0,
  "content_sha256" TEXT NOT NULL DEFAULT '',
  "file_name" TEXT NOT NULL DEFAULT '',
  "properties_json" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

CREATE INDEX "UX_graphic_image_layer_id" ON "graphic_image" ("layer_id");
CREATE INDEX "UX_graphic_image_image_id" ON "graphic_image" ("image_id");
CREATE INDEX "UX_graphic_image_content_sha256" ON "graphic_image" ("content_sha256");

-- [Tables] Added table: pad_geometry_contour
-- pad 自由多边形轮廓(pad_geometry_contour)。用于 FreePoly 等非常规 pad 外形；外环/内孔按 contour_type + seq_no 组织。
CREATE TABLE "pad_geometry_contour" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "pad_geometry_id" INTEGER NOT NULL DEFAULT -1,
  "contour_type" INTEGER NOT NULL DEFAULT 1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: pad_geometry_contour_segment
-- pad 自由多边形轮廓段(pad_geometry_contour_segment)。pad_geometry_contour 的子表，按线段/圆弧描述轮廓路径。
CREATE TABLE "pad_geometry_contour_segment" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "contour_id" INTEGER NOT NULL DEFAULT -1,
  "seq_no" INTEGER NOT NULL DEFAULT 0,
  "segment_type" INTEGER NOT NULL DEFAULT 1,
  "x1" INTEGER NOT NULL DEFAULT 0,
  "y1" INTEGER NOT NULL DEFAULT 0,
  "x2" INTEGER NOT NULL DEFAULT 0,
  "y2" INTEGER NOT NULL DEFAULT 0,
  "cx" INTEGER NOT NULL DEFAULT 0,
  "cy" INTEGER NOT NULL DEFAULT 0,
  "radius" INTEGER NOT NULL DEFAULT 0,
  "clockwise" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

-- [Tables] Added table: backdrill_operation
-- 已生成的背钻加工记录(backdrill_operation)，一次背钻对应一条记录。
CREATE TABLE "backdrill_operation" (
  "id" INTEGER NOT NULL DEFAULT -1,
  "target_kind" INTEGER NOT NULL DEFAULT 0,
  "target_id" INTEGER NOT NULL DEFAULT -1,
  "source_drill_geometry_id" INTEGER NOT NULL DEFAULT -1,
  "rule_id" TEXT DEFAULT '',
  "x_mm" INTEGER NOT NULL DEFAULT 0,
  "y_mm" INTEGER NOT NULL DEFAULT 0,
  "from_layer_id" INTEGER NOT NULL DEFAULT -1,
  "to_layer_id" INTEGER NOT NULL DEFAULT -1,
  "no_cut_layer_id" INTEGER NOT NULL DEFAULT -1,
  "source_drill_diameter" INTEGER NOT NULL DEFAULT 0,
  "backdrill_diameter" INTEGER NOT NULL DEFAULT 0,
  "drill_depth" INTEGER NOT NULL DEFAULT 0,
  "manufacturing_stub_length" INTEGER NOT NULL DEFAULT 0,
  "remaining_stub_length" INTEGER DEFAULT 0,
  "max_pth_stub" INTEGER DEFAULT 0,
  "min_pin_pth" INTEGER DEFAULT 0,
  "diameter_oversize" INTEGER NOT NULL DEFAULT 0,
  "antipad_oversize" INTEGER NOT NULL DEFAULT 0,
  "keepout_expansion" INTEGER NOT NULL DEFAULT 0,
  "regular_pad_reduction" INTEGER NOT NULL DEFAULT 0,
  "solder_mask_expansion" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "uq_backdrill_operation_target_hole_pair" ON "backdrill_operation" ("target_kind", "target_id", "source_drill_geometry_id", "from_layer_id", "to_layer_id");
CREATE INDEX "idx_backdrill_operation_layer_pair_diameter" ON "backdrill_operation" ("from_layer_id", "to_layer_id", "backdrill_diameter");

-- [Tables] Added table: component_group
-- 器件分组
CREATE TABLE "component_group" (
  "id" INTEGER NOT NULL DEFAULT 0,
  "name" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("id")
);

CREATE INDEX "UX_component_group_name" ON "component_group" ("name");

