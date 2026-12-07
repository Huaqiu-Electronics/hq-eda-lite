/**
 * POST /api/pcb/create：写出一份新的 .hqpcbx，再按字典脚本建表、导入并建立 RTree。
 * 会话指向这份真实文件，之后的保存写回同一路径。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardEdit, editBoard } from "../src/board/boardEdit";
import { encodeCell } from "./codec/plainText";
import { openHqpcbxFile, readDictionaryScript, type OpenedTextProject } from "./openHqpcbxProject";

export const CREATE_PROJECT_OK = "新建工程文件成功";
export const CREATE_PROJECT_FAIL = "新建工程文件失败。";
export const LOAD_PROJECT_OK = "已加载工程数据";
export const LOAD_PROJECT_PENDING = "路径尚未就绪，未加载网表或封装。";
export const LOAD_PROJECT_FAIL = "加载工程数据失败。";
export const DEFAULT_PROJECT_NAME = "hqpcb_demo.hqpcbx";
export const DEFAULT_PROJECT_DIR_NAME = "hqpcbprojects";

const UNITS = ["mm", "mil", "inch", "micron", "cm"] as const;
const STORE_PER_MM = 1_000_000;

export type ProjectUnit = (typeof UNITS)[number];

export interface FootprintLibrary {
  path: string;
  enable: boolean;
}

export interface LibraryStatus extends FootprintLibrary {
  exists: boolean;
  loaded: boolean;
  footprintCount: number;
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
  footprintCount?: number;
  netlistPath?: string;
  netlistLoaded?: boolean;
  libraries?: LibraryStatus[];
  opened?: OpenedTextProject;
}

export interface LoadProjectInput {
  netlist?: unknown;
  stackComponents?: unknown;
  footprintLibraries?: unknown;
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

function readNetlist(filePath: string): NetlistDoc | { missing: true } | CreatedHqpcbxProject {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { missing: true };
  const xml = fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, "");
  if (!/<netlist[\s>]/i.test(xml)) return { missing: true };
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

function footprintFiles(libPath: string): { name: string; file: string }[] | null {
  const abs = path.resolve(libPath);
  if (!fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    if (!/\.(kicad_mod|fpt)$/i.test(abs)) return [];
    return [{ name: path.basename(abs, path.extname(abs)), file: abs }];
  }
  const found: { name: string; file: string }[] = [];
  const seen = new Set<string>();
  const walk = (dir: string) => {
    let real = dir;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      const full = path.join(real, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(kicad_mod|fpt)$/i.test(entry.name)) {
        found.push({ name: path.basename(entry.name, path.extname(entry.name)), file: full });
      }
    }
  };
  walk(abs);
  return found;
}

function libraryStatus(libraries: FootprintLibrary[]): { status: LibraryStatus[]; symbols: { id: number; name: string; library: string; file: string }[] } {
  const status: LibraryStatus[] = [];
  const symbols: { id: number; name: string; library: string; file: string }[] = [];
  for (const lib of libraries) {
    const files = lib.enable ? footprintFiles(lib.path) : null;
    const exists = lib.enable ? files !== null : fs.existsSync(path.resolve(lib.path));
    const loaded = Boolean(lib.enable && files);
    if (loaded && files) {
      for (const file of files) {
        symbols.push({ id: symbols.length + 1, name: file.name, library: path.resolve(lib.path), file: file.file });
      }
    }
    status.push({
      path: lib.path,
      enable: lib.enable,
      exists,
      loaded,
      footprintCount: loaded && files ? files.length : 0,
    });
  }
  return { status, symbols };
}

function buildText(opts: {
  filePath: string;
  name: string;
  dictVersion: string;
  layerCount: number;
  unit: ProjectUnit;
  stackComponents: boolean;
  libraries: FootprintLibrary[];
  libraryInfo: ReturnType<typeof libraryStatus>;
  netlistPath: string;
  netlistLoaded: boolean;
  netlist: NetlistDoc | null;
}): string {
  const designName = opts.name.replace(/\.hqpcbx$/i, "");
  const meta = [
    pipeRow(["dict_version", opts.dictVersion]),
    pipeRow(["dict_init_script", "HQPCBLite_Table_Initialization.sql"]),
    pipeRow(["unit", opts.unit]),
    pipeRow(["layer_count", String(opts.layerCount)]),
    pipeRow(["stack_components", opts.stackComponents ? "true" : "false"]),
    pipeRow(["netlist_path", opts.netlistPath]),
    pipeRow(["netlist_loaded", opts.netlistLoaded ? "true" : "false"]),
    pipeRow(["file_summary", JSON.stringify({
      conductor_layers: opts.layerCount,
      components: opts.netlist?.components.length ?? 0,
      nets: new Set(opts.netlist?.rows.map((row) => row.net) || []).size,
      footprints: opts.libraryInfo.symbols.length,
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
  parts.push(section(
    "symbol_def",
    "id:INTEGER:-1|footprint_name:TEXT:''|package_name:TEXT:''|definition_key:TEXT:''|raw_definition:TEXT:''",
    opts.libraryInfo.symbols.map((symbol) => pipeRow([
      String(symbol.id),
      symbol.name,
      symbol.name,
      symbol.library,
      symbol.file,
    ])),
  ));
  const nets = [...new Set(opts.netlist?.rows.map((row) => row.net) || [])];
      parts.push(section("constraint_net", "id:INTEGER:-1|netname:TEXT:''", nets.map((net, index) => pipeRow([String(index + 1), net]))));
      parts.push(section(
        "netlist",
        "id:INTEGER:-1|net_name:TEXT:''|comp_name:TEXT:''|package_name:TEXT:''|pin_num:TEXT:''|pin_name:TEXT:''|footprint:TEXT:''",
    (opts.netlist?.rows || []).map((row, index) => pipeRow([
          String(index + 1),
          row.net,
          row.comp,
          row.packageName,
          row.pinNum,
          row.pinName,
          row.footprint,
        ])),
      ));
  const components = opts.netlist?.components || [];
  const columns = Math.max(1, Math.ceil(Math.sqrt(components.length || 1)));
      parts.push(section(
        "component_instance",
        "id:INTEGER:-1|refdes:TEXT:''|instance_name:TEXT:''|package_name:TEXT:''|x_mm:INTEGER:0|y_mm:INTEGER:0|layer_id:INTEGER:0|placed_flag:INTEGER:0",
    components.map((comp, index) => {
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
  let netlistLoaded = false;
  const netlistPath = String(input.netlist || "").trim();
  if (netlistPath) {
    const parsed = readNetlist(netlistPath);
    if ("ok" in parsed) return parsed;
    if (!("missing" in parsed)) {
    netlist = parsed;
      netlistLoaded = true;
  }
  }
  const libraryInfo = libraryStatus(libraries);

  if (fs.existsSync(filePath) && !overwrite) {
    return reuseHqpcbxProject(filePath, input);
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
    libraryInfo,
    netlistPath,
    netlistLoaded,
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
    footprintCount: libraryInfo.symbols.length,
    netlistPath,
    netlistLoaded,
    libraries: libraryInfo.status,
    opened,
  };
}

function setMeta(board: BoardEdit, key: string, value: string) {
  const table = board.table("project_meta");
  const row = table.rows.find((item) => item.key === key);
  if (row) row.value = value;
  else table.add({ key, value });
}

function clearRows(board: BoardEdit, name: string) {
  const table = board.table(name);
  for (const row of [...table.rows]) table.remove(row);
}

function placeComponents(board: BoardEdit, doc: NetlistDoc, stackComponents: boolean) {
  clearRows(board, "constraint_net");
  clearRows(board, "netlist");
  clearRows(board, "component_instance");
  const nets = [...new Set(doc.rows.map((row) => row.net))];
  nets.forEach((net, index) => board.table("constraint_net").add({ id: String(index + 1), netname: net }));
  doc.rows.forEach((row, index) => board.table("netlist").add({
    id: String(index + 1),
    net_name: row.net,
    comp_name: row.comp,
    package_name: row.packageName,
    pin_num: row.pinNum,
    pin_name: row.pinName,
    footprint: row.footprint,
  }));
  const columns = Math.max(1, Math.ceil(Math.sqrt(doc.components.length || 1)));
  doc.components.forEach((comp, index) => {
    const x = stackComponents ? 0 : (index % columns) * 10 * STORE_PER_MM;
    const y = stackComponents ? 0 : Math.floor(index / columns) * 10 * STORE_PER_MM;
    board.table("component_instance").add({
      id: String(index + 1),
      refdes: comp.name,
      instance_name: comp.name,
      package_name: comp.packageName,
      x_mm: String(x),
      y_mm: String(y),
      layer_id: "0",
      placed_flag: "1",
    });
  });
}

/** 同名工程已存在时不覆盖板子，只按本次路径重新加载网表和封装。 */
function reuseHqpcbxProject(filePath: string, input: CreateProjectInput): CreatedHqpcbxProject {
  const loaded = loadHqpcbxSources(filePath, {
    netlist: input.netlist,
    stackComponents: input.stackComponents,
    footprintLibraries: input.footprintLibraries,
  });
  if (!loaded.ok) {
    return { ok: false, message: CREATE_PROJECT_FAIL, detail: loaded.detail, path: filePath };
  }
  let layerCount = 2;
  let unit: ProjectUnit = "mm";
  let stackComponents = true;
  try {
    const board = new BoardEdit(fs.readFileSync(filePath, "utf8"));
    const meta = new Map(board.rows("project_meta").map((row) => [row.key, row.value]));
    const count = Number(meta.get("layer_count"));
    if (Number.isInteger(count) && count >= 2) layerCount = count;
    const storedUnit = meta.get("unit") || "";
    if ((UNITS as readonly string[]).includes(storedUnit)) unit = storedUnit as ProjectUnit;
    stackComponents = meta.get("stack_components") !== "false";
  } catch { /* 加载已经确认文件可读 */ }
  return {
    ok: true,
    message: CREATE_PROJECT_OK,
    path: filePath,
    name: path.basename(filePath),
    directory: path.dirname(filePath),
    layerCount,
    unit,
    stackComponents,
    componentCount: loaded.componentCount,
    netCount: loaded.netCount,
    libraryCount: loaded.libraryCount,
    footprintCount: loaded.footprintCount,
    netlistPath: loaded.netlistPath,
    netlistLoaded: loaded.netlistLoaded,
    libraries: loaded.libraries,
    opened: loaded.opened,
  };
}

/**
 * 按工程里记下的路径，或本次提交的新路径，加载已经存在的网表和封装。
 * 路径还不存在，或文件还不是 .vnt 时，只更新记录，不改已有的网表和封装数据。
 */
export function loadHqpcbxSources(
  filePath: string,
  input: LoadProjectInput = {},
  persist?: (edit: (board: BoardEdit) => void) => void,
): CreatedHqpcbxProject {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) return { ok: false, message: LOAD_PROJECT_FAIL, detail: "project file not found: " + abs };
  let current: BoardEdit;
  try {
    current = new BoardEdit(fs.readFileSync(abs, "utf8"));
  } catch (error) {
    return { ok: false, message: LOAD_PROJECT_FAIL, detail: error instanceof Error ? error.message : String(error) };
  }
  const storedNetlist = current.rows("project_meta").find((row) => row.key === "netlist_path")?.value || "";
  const netlistPath = input.netlist === undefined || input.netlist === null
    ? storedNetlist
    : String(input.netlist).trim();
  let netlist: NetlistDoc | null = null;
  let netlistLoaded = false;
  if (netlistPath) {
    const parsed = readNetlist(netlistPath);
    if ("ok" in parsed) return { ok: false, message: LOAD_PROJECT_FAIL, detail: parsed.detail };
    if (!("missing" in parsed)) {
      netlist = parsed;
      netlistLoaded = true;
    }
  }
  const libraries = input.footprintLibraries === undefined
    ? current.rows("project_library_pathes").map((row) => ({ path: row.path, enable: row.enable !== "0" && row.enable !== "false" }))
    : librariesOf(input.footprintLibraries);
  if (!Array.isArray(libraries)) return { ok: false, message: LOAD_PROJECT_FAIL, detail: libraries.detail };
  const libraryInfo = libraryStatus(libraries);
  const stackRow = current.rows("project_options").find((row) => row.name === "stackComponents");
  const stackComponents = input.stackComponents === undefined || input.stackComponents === null || input.stackComponents === ""
    ? stackRow ? stackRow.value !== "false" : true
    : boolOption(input.stackComponents, true);

  const write = (board: BoardEdit) => {
    setMeta(board, "netlist_path", netlistPath);
    setMeta(board, "netlist_loaded", netlistLoaded ? "true" : "false");
    if (input.stackComponents !== undefined && input.stackComponents !== null && input.stackComponents !== "") {
      const option = board.table("project_options").rows.find((row) => row.name === "stackComponents");
      if (option) option.value = stackComponents ? "true" : "false";
      setMeta(board, "stack_components", stackComponents ? "true" : "false");
    }
    const previous = new Set(board.rows("project_library_pathes").map((row) => path.resolve(row.path)));
    const nextPaths = new Set(libraries.map((lib) => path.resolve(lib.path)));
    const refreshed = new Set(libraryInfo.status.filter((lib) => lib.loaded).map((lib) => path.resolve(lib.path)));
    const symbols = board.table("symbol_def");
    for (const row of [...symbols.rows]) {
      const key = row.definition_key ? path.resolve(row.definition_key) : "";
      if (refreshed.has(key) || (previous.has(key) && !nextPaths.has(key))) symbols.remove(row);
    }
    clearRows(board, "project_library_pathes");
    libraries.forEach((lib, index) => board.table("project_library_pathes").add({
      id: String(index + 1),
      kind: "footprint",
      ordinal: String(index),
      path: lib.path,
      enable: lib.enable ? "1" : "0",
    }));
    let nextSymbol = 1;
    for (const row of board.rows("symbol_def")) {
      const id = Number(row.id);
      if (Number.isInteger(id) && id >= nextSymbol) nextSymbol = id + 1;
    }
    for (const symbol of libraryInfo.symbols) {
      board.table("symbol_def").add({
        id: String(nextSymbol++),
        footprint_name: symbol.name,
        package_name: symbol.name,
        definition_key: symbol.library,
        raw_definition: symbol.file,
      });
    }
    if (netlist) placeComponents(board, netlist, stackComponents);
    const componentCount = netlist ? netlist.components.length : board.rows("component_instance").length;
    const netCount = netlist
      ? new Set(netlist.rows.map((row) => row.net)).size
      : new Set(board.rows("constraint_net").map((row) => row.netname).filter(Boolean)).size;
    setMeta(board, "file_summary", JSON.stringify({
      components: componentCount,
      nets: netCount,
      footprints: board.rows("symbol_def").length,
    }));
  };
  try {
    if (persist) persist(write);
    else editBoard(abs, write);
  } catch (error) {
    return { ok: false, message: LOAD_PROJECT_FAIL, detail: error instanceof Error ? error.message : String(error), path: abs };
  }
  const opened = openHqpcbxFile(abs);
  if (!opened.ok) {
    return { ok: false, message: LOAD_PROJECT_FAIL, detail: opened.detail || opened.message, path: abs };
  }
  const waiting = (Boolean(netlistPath) && !netlistLoaded) || libraryInfo.status.some((lib) => lib.enable && !lib.exists);
  const loaded = netlistLoaded || libraryInfo.status.some((lib) => lib.loaded);
  return {
    ok: true,
    message: loaded ? LOAD_PROJECT_OK : waiting ? LOAD_PROJECT_PENDING : LOAD_PROJECT_OK,
    path: abs,
    netlistPath,
    netlistLoaded,
    componentCount: netlist?.components.length ?? 0,
    netCount: netlist ? new Set(netlist.rows.map((row) => row.net)).size : 0,
    footprintCount: libraryInfo.symbols.length,
    libraryCount: libraries.length,
    libraries: libraryInfo.status,
    opened,
  };
}
