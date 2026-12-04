/**
 * POST /api/pcb/create：写出一份新的 .hqpcbx，再按字典脚本建表、导入并建立 RTree。
 * 会话指向这份真实文件，之后的保存写回同一路径。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeCell } from "./codec/plainText";
import { openHqpcbxFile, readDictionaryScript, type OpenedTextProject } from "./openHqpcbxProject";

export const CREATE_PROJECT_OK = "新建工程文件成功";
export const CREATE_PROJECT_FAIL = "新建工程文件失败。";
export const DEFAULT_PROJECT_NAME = "hqpcb_demo.hqpcbx";
export const DEFAULT_PROJECT_DIR_NAME = "hqpcbprojects";

const UNITS = ["mm", "mil", "inch", "micron", "cm"] as const;
const STORE_PER_MM = 1_000_000;

export type ProjectUnit = (typeof UNITS)[number];

export interface FootprintLibrary {
  path: string;
  enable: boolean;
}

export interface CreateProjectInput {
  name?: unknown;
  directory?: unknown;
  dir?: unknown;
  path?: unknown;
  layerCount?: unknown;
  unit?: unknown;
  netlist?: unknown;
  stackComponents?: unknown;
  footprintLibraries?: unknown;
  overwrite?: unknown;
}

export interface CreatedHqpcbxProject {
  ok: boolean;
  message: string;
  detail?: string;
  path?: string;
  name?: string;
  directory?: string;
  layerCount?: number;
  unit?: ProjectUnit;
  stackComponents?: boolean;
  componentCount?: number;
  netCount?: number;
  libraryCount?: number;
  opened?: OpenedTextProject;
}

interface NetlistDoc {
  components: { name: string; packageName: string; footprint: string }[];
  rows: { net: string; comp: string; packageName: string; pinNum: string; pinName: string; footprint: string }[];
}

export function defaultProjectDirectory(): string {
  return path.join(os.homedir(), DEFAULT_PROJECT_DIR_NAME);
}

function fail(detail: string): CreatedHqpcbxProject {
  return { ok: false, message: CREATE_PROJECT_FAIL, detail };
}

function boolOption(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const text = String(value).trim().toLowerCase();
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0") return false;
  return fallback;
}

function projectFileName(value: unknown): string | CreatedHqpcbxProject {
  const name = String(value || DEFAULT_PROJECT_NAME).trim() || DEFAULT_PROJECT_NAME;
  if (name !== path.basename(name) || name.includes("..")) return fail("invalid project name");
  if (!name.toLowerCase().endsWith(".hqpcbx")) return fail("project name must end with .hqpcbx");
  return name;
}

function layerCountOf(value: unknown): number | CreatedHqpcbxProject {
  if (value === undefined || value === null || value === "") return 2;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 2 || n > 999) return fail("layerCount must be an integer from 2 to 999");
  return n;
}

function unitOf(value: unknown): ProjectUnit | CreatedHqpcbxProject {
  if (value === undefined || value === null || value === "") return "mm";
  const unit = String(value).trim().toLowerCase();
  if (!(UNITS as readonly string[]).includes(unit)) return fail("unit must be mm, mil, inch, micron, or cm");
  return unit as ProjectUnit;
}

function librariesOf(value: unknown): FootprintLibrary[] | CreatedHqpcbxProject {
  if (value === undefined || value === null || value === "") return [];
  if (!Array.isArray(value)) return fail("footprintLibraries must be a list");
  const libraries: FootprintLibrary[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const libPath = item.trim();
      if (!libPath) return fail("footprint library path is empty");
      libraries.push({ path: libPath, enable: true });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return fail("footprint library must be a path or an object");
    const record = item as Record<string, unknown>;
    const libPath = String(record.path || record.dir || record.library || "").trim();
    if (!libPath) return fail("footprint library path is empty");
    libraries.push({ path: libPath, enable: boolOption(record.enable ?? record.enabled, true) });
  }
  return libraries;
}

function xmlAttr(tag: string, name: string): string {
  const matched = tag.match(new RegExp("\\b" + name + "\\s*=\\s*\"([^\"]*)\"", "i"));
  if (!matched) return "";
  return matched[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function readNetlist(filePath: string): NetlistDoc | CreatedHqpcbxProject {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return fail("netlist file not found: " + abs);
  const xml = fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, "");
  if (!/<netlist[\s>]/i.test(xml)) return fail("netlist is not an HQPCB .vnt file");
  const packages = new Map<string, { footprint: string; pins: Map<string, string> }>();
  for (const block of xml.matchAll(/<package\b([^>]*)>([\s\S]*?)<\/package>/gi)) {
    const name = xmlAttr(block[1], "name");
    if (!name) continue;
    const pins = new Map<string, string>();
    for (const pin of block[2].matchAll(/<pin\b([^>]*)\/?>/gi)) {
      const number = xmlAttr(pin[1], "number");
      if (number) pins.set(number, xmlAttr(pin[1], "name"));
    }
    packages.set(name, { footprint: xmlAttr(block[1], "footprint"), pins });
  }
  const components: NetlistDoc["components"] = [];
  const seen = new Set<string>();
  for (const tag of xml.matchAll(/<component\b([^>]*)\/?>/gi)) {
    const name = xmlAttr(tag[1], "name");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const packageName = xmlAttr(tag[1], "package");
    components.push({
      name,
      packageName,
      footprint: packages.get(packageName)?.footprint || "",
    });
  }
  const rows: NetlistDoc["rows"] = [];
  for (const block of xml.matchAll(/<net\b([^>]*)>([\s\S]*?)<\/net>/gi)) {
    const net = xmlAttr(block[1], "name");
    if (!net) continue;
    for (const node of block[2].matchAll(/<node\b([^>]*)\/?>/gi)) {
      const comp = xmlAttr(node[1], "comp");
      const pinNum = xmlAttr(node[1], "pinnum") || xmlAttr(node[1], "pin");
      const pkg = components.find((item) => item.name === comp);
      const pack = pkg ? packages.get(pkg.packageName) : undefined;
      rows.push({
        net,
        comp,
        packageName: pkg?.packageName || "",
        pinNum,
        pinName: pack?.pins.get(pinNum) || "",
        footprint: pkg?.footprint || "",
      });
    }
  }
  return { components, rows };
}

function pipeRow(cells: string[]): string {
  return cells.map((cell) => encodeCell(cell)).join("|");
}

function section(name: string, columns: string, rows: string[]): string {
  return ["begin:" + name + "|" + columns, ...rows, "end:" + name].join("\n");
}

function conductorName(index: number, count: number): string {
  if (index === 0) return "Conductor1";
  if (index === count - 1) return "Conductor" + count;
  return "Conductor" + (index + 1);
}

const FIXED_LAYERS: { id: number; name: string; group: string }[] = [
  { id: 1000, name: "Soldermask Top", group: "mask" },
  { id: 1001, name: "Soldermask Bottom", group: "mask" },
  { id: 1004, name: "Silkscreen Top", group: "silkscreen" },
  { id: 1005, name: "Silkscreen Bottom", group: "silkscreen" },
  { id: 3000, name: "Board Outline", group: "board" },
];

function buildText(opts: {
  filePath: string;
  name: string;
  dictVersion: string;
  layerCount: number;
  unit: ProjectUnit;
  stackComponents: boolean;
  libraries: FootprintLibrary[];
  netlist: NetlistDoc | null;
}): string {
  const designName = opts.name.replace(/\.hqpcbx$/i, "");
  const meta = [
    pipeRow(["dict_version", opts.dictVersion]),
    pipeRow(["dict_init_script", "HQPCBLite_Table_Initialization.sql"]),
    pipeRow(["unit", opts.unit]),
    pipeRow(["layer_count", String(opts.layerCount)]),
    pipeRow(["stack_components", opts.stackComponents ? "true" : "false"]),
    pipeRow(["file_summary", JSON.stringify({
      conductor_layers: opts.layerCount,
      components: opts.netlist?.components.length ?? 0,
      nets: new Set(opts.netlist?.rows.map((row) => row.net) || []).size,
    })]),
  ];
  const layers: string[] = [];
  const configs: string[] = [];
  for (let i = 0; i < opts.layerCount; i++) {
    const name = conductorName(i, opts.layerCount);
    layers.push(pipeRow([String(i), String(i), name, name, "conductor", "1", String(i), "1"]));
    configs.push(pipeRow([String(i), name, "2", "0", "0", "5", "1", "2", "184", "115", "51", "255", "1"]));
  }
  for (const layer of FIXED_LAYERS) {
    layers.push(pipeRow([String(layer.id), String(layer.id), layer.name, layer.name, layer.group, "0", "", "1"]));
    configs.push(pipeRow([String(layer.id), layer.name, "2", "0", "0", "5", "1", "2", "180", "180", "180", "255", "1"]));
  }
  const parts = [
    "file:hq-pcbx|version:1.0|encoding:utf-8mb4",
    section("project_meta", "key:TEXT:''|value:TEXT:''", meta),
    section("design", "id:INTEGER:-1|designName:TEXT:''|unitName:TEXT:''|sourceFile:TEXT:''", [
      pipeRow(["1", designName, opts.unit, opts.filePath]),
    ]),
    section(
      "layer",
      "id:INTEGER:-1|layer_id:INTEGER:0|cad_layer_name:TEXT:''|logical_layer_name:TEXT:''|layer_group:TEXT:''|is_conductor:INTEGER:0|conductor_index:INTEGER:0|is_visible:INTEGER:0",
      layers,
    ),
    section(
      "layer_configuration",
      "id:INTEGER:-1|name:TEXT:''|mode:INTEGER:0|last_mode:INTEGER:0|angle:INTEGER:0|pitch:INTEGER:0|width:INTEGER:0|outline:INTEGER:0|r:INTEGER:0|g:INTEGER:0|b:INTEGER:0|a:INTEGER:0|selected:INTEGER:0",
      configs,
    ),
    section("project_options", "id:INTEGER:-1|name:TEXT:''|value:TEXT:''", [
      pipeRow(["1", "stackComponents", opts.stackComponents ? "true" : "false"]),
      pipeRow(["2", "unit", opts.unit]),
      pipeRow(["3", "layerCount", String(opts.layerCount)]),
    ]),
  ];
  if (opts.libraries.length) {
    parts.push(section(
      "project_library_pathes",
      "id:INTEGER:-1|kind:TEXT:''|ordinal:INTEGER:0|path:TEXT:''|enable:INTEGER:0",
      opts.libraries.map((lib, index) => pipeRow([
        String(index + 1),
        "footprint",
        String(index),
        lib.path,
        lib.enable ? "1" : "0",
      ])),
    ));
  }
  if (opts.netlist) {
    const nets = [...new Set(opts.netlist.rows.map((row) => row.net))];
    if (nets.length) {
      parts.push(section("constraint_net", "id:INTEGER:-1|netname:TEXT:''", nets.map((net, index) => pipeRow([String(index + 1), net]))));
    }
    if (opts.netlist.rows.length) {
      parts.push(section(
        "netlist",
        "id:INTEGER:-1|net_name:TEXT:''|comp_name:TEXT:''|package_name:TEXT:''|pin_num:TEXT:''|pin_name:TEXT:''|footprint:TEXT:''",
        opts.netlist.rows.map((row, index) => pipeRow([
          String(index + 1),
          row.net,
          row.comp,
          row.packageName,
          row.pinNum,
          row.pinName,
          row.footprint,
        ])),
      ));
    }
    if (opts.netlist.components.length) {
      const columns = Math.max(1, Math.ceil(Math.sqrt(opts.netlist.components.length)));
      parts.push(section(
        "component_instance",
        "id:INTEGER:-1|refdes:TEXT:''|instance_name:TEXT:''|package_name:TEXT:''|x_mm:INTEGER:0|y_mm:INTEGER:0|layer_id:INTEGER:0|placed_flag:INTEGER:0",
        opts.netlist.components.map((comp, index) => {
          const x = opts.stackComponents ? 0 : (index % columns) * 10 * STORE_PER_MM;
          const y = opts.stackComponents ? 0 : Math.floor(index / columns) * 10 * STORE_PER_MM;
          return pipeRow([
            String(index + 1),
            comp.name,
            comp.name,
            comp.packageName,
            String(x),
            String(y),
            "0",
            "1",
          ]);
        }),
      ));
    }
  }
  parts.push("file:finish", "");
  return parts.join("\n");
}

/** 创建工程文本、按初始化脚本建表并建立 RTree。失败时不保留半成品文件。 */
export function createHqpcbxProject(input: CreateProjectInput = {}): CreatedHqpcbxProject {
  const name = projectFileName(input.name);
  if (typeof name !== "string") return name;
  const layerCount = layerCountOf(input.layerCount);
  if (typeof layerCount !== "number") return layerCount;
  const unit = unitOf(input.unit);
  if (typeof unit !== "string") return unit;
  const libraries = librariesOf(input.footprintLibraries);
  if (!Array.isArray(libraries)) return libraries;
  const stackComponents = boolOption(input.stackComponents, true);
  const overwrite = boolOption(input.overwrite, false);

  let directory = String(input.directory || input.dir || "").trim();
  let filePath = "";
  const explicit = String(input.path || "").trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (resolved.toLowerCase().endsWith(".hqpcbx")) {
      filePath = resolved;
      directory = path.dirname(resolved);
    } else {
      directory = resolved;
    }
  }
  if (!directory) directory = defaultProjectDirectory();
  if (!filePath) filePath = path.join(path.resolve(directory), name);
  directory = path.dirname(filePath);

  let netlist: NetlistDoc | null = null;
  const netlistPath = String(input.netlist || "").trim();
  if (netlistPath) {
    const parsed = readNetlist(netlistPath);
    if ("ok" in parsed) return parsed;
    netlist = parsed;
  }

  if (fs.existsSync(filePath) && !overwrite) {
    return fail("project file already exists: " + filePath);
  }

  let script: { version: string };
  try {
    script = readDictionaryScript();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (!script.version) return fail("dictionary script has no version");

  const text = buildText({
    filePath,
    name: path.basename(filePath),
    dictVersion: script.version,
    layerCount,
    unit,
    stackComponents,
    libraries,
    netlist,
  });
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(filePath, text, "utf8");
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const opened = openHqpcbxFile(filePath);
  if (!opened.ok) {
    try { fs.unlinkSync(filePath); } catch { /* leave the directory */ }
    return { ok: false, message: CREATE_PROJECT_FAIL, detail: opened.detail || opened.message, path: filePath };
  }
  const netCount = netlist ? new Set(netlist.rows.map((row) => row.net)).size : 0;
  return {
    ok: true,
    message: CREATE_PROJECT_OK,
    path: filePath,
    name: path.basename(filePath),
    directory,
    layerCount,
    unit,
    stackComponents,
    componentCount: netlist?.components.length ?? 0,
    netCount,
    libraryCount: libraries.length,
    opened,
  };
}
