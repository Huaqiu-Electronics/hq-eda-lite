import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardError } from "../board/boardEdit";
import { convertFootprint } from "../kicadToVenus/index";

export const DEFAULT_XINLING_BASE_URL = "https://www.eda.cn";
export const DEFAULT_XINLING_ACCESS_KEY = "5f16d2ba228fb4744ad36da14bc1b53d";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_FOOTPRINT_BYTES = 10 * 1024 * 1024;
const MAX_STEP_BYTES = 20 * 1024 * 1024;

export interface XinlingClientOptions {
  baseUrl?: string;
  accessKey?: string;
  cacheDir?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface XinlingCategory {
  cateId: number;
  cateName: string;
  cateDisplayName: string;
  parentId: number;
  level: number;
}

export interface XinlingPartSummary {
  mpn: string;
  value: string;
  manufacturer: string;
  manufacturerId: string;
  category: string;
  categoryId: string;
  package: string;
  description: string;
  image: string;
  sku: string;
  datasheet: string;
  footprintFileUrl: string;
  footprintName: string;
  strHtml: string;
  attrs: unknown[];
}

export interface XinlingSearchParams {
  desc: string;
  cateId?: number;
  pageNum?: number;
  pageSize?: number;
  mfgList?: string[];
}

export interface XinlingSearchResult {
  total: number;
  pages: number;
  pageNum: number;
  pageSize: number;
  records: XinlingPartSummary[];
}

export interface XinlingCadAssets {
  footprintUrl: string;
  footprintName: string;
  symbolUrl: string;
  symbolName: string;
  stepUrl: string;
  stepName: string;
}

export interface XinlingPartDetail {
  leaderPartId: string;
  mfgId: string;
  mfg: string;
  mpn: string;
  description: string;
  datasheet: string;
  image: string;
  lifecycle: string;
  strHtml: string;
  cateList: unknown[];
  supplyChainVOList: unknown[];
  groupAttrInfoVOList: unknown[];
  fileInfoVOList: unknown[];
  imageInfoVOList: unknown[];
  cadUrlList: unknown[];
  cad: XinlingCadAssets;
}

export interface XinlingDetailQuery {
  strHtml?: string;
  manufacturer_id?: string;
  mpn?: string;
  mfgMpnCode?: string;
}

export interface XinlingResolveQuery {
  strHtml?: string;
  mpn?: string;
  manufacturerId?: string;
  mfgMpnCode?: string;
  desc?: string;
  package?: string;
  includeStep?: boolean;
}

export interface ResolvedXinlingAssets {
  part: {
    mpn: string;
    value: string;
    manufacturer: string;
    package: string;
    description: string;
    datasheet: string;
    strHtml: string;
    footprintName: string;
    footprintUrl: string;
    stepUrl: string;
  };
  kicadMod?: string;
  fptXml: string;
  stepBytes?: Buffer;
  stepName?: string;
  warnings: Array<{ message: string; line?: number; column?: number }>;
}

/** Normalize protocol-relative CDN URLs (`//...`) and validate http/https scheme. */
export function normalizeAssetUrl(raw?: string | null): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function resolveClientConfig(opts: XinlingClientOptions = {}) {
  const baseUrl = (
    opts.baseUrl ||
    process.env.XINLING_API_BASE ||
    DEFAULT_XINLING_BASE_URL
  ).replace(/\/+$/, "");
  const accessKey =
    opts.accessKey || process.env.XINLING_ACCESS_KEY || DEFAULT_XINLING_ACCESS_KEY;
  const cacheDir =
    opts.cacheDir ||
    process.env.PCB_LIBRARY_CACHE_DIR ||
    path.join(os.homedir(), ".hqpcb-lite", "cache", "xinling");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  return { baseUrl, accessKey, cacheDir, timeoutMs, fetchImpl };
}

async function requestXinlingJson(
  route: string,
  init: { method: "GET" | "POST"; body?: unknown },
  opts: XinlingClientOptions = {},
): Promise<Record<string, unknown>> {
  const { baseUrl, accessKey, timeoutMs, fetchImpl } = resolveClientConfig(opts);
  const url = `${baseUrl}${route.startsWith("/") ? route : `/${route}`}`;
  const headers: Record<string, string> = { "Access-Key": accessKey };
  let body: string | undefined;
  if (init.method === "POST") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body ?? {});
  }

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: init.method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw boardError(
      503,
      `Xinling API request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    throw boardError(503, `Xinling API HTTP ${res.status} on ${route}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw boardError(503, `Xinling API returned invalid JSON on ${route}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw boardError(503, `Xinling API returned unexpected payload on ${route}`);
  }
  const rec = payload as Record<string, unknown>;
  const code = Number(rec.code);
  if (code !== 200000 && code !== 200) {
    const msg = String(rec.message || `error code ${String(rec.code)}`);
    throw boardError(503, `Xinling API error: ${msg}`);
  }
  return rec;
}

/** Query the Xinling curated category tree. */
export async function getXinlingCategories(
  opts: XinlingClientOptions = {},
): Promise<XinlingCategory[]> {
  const json = await requestXinlingJson(
    "/openapi/products/elecfans/chosenCateTree",
    { method: "GET" },
    opts,
  );
  const list = Array.isArray(json.result)
    ? json.result
    : Array.isArray(json.data)
      ? json.data
      : [];
  return list.map((raw) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      cateId: Number(r.cateId ?? 0),
      cateName: String(r.cateName ?? ""),
      cateDisplayName: String(r.cateDisplayName ?? r.cateName ?? ""),
      parentId: Number(r.parentId ?? 0),
      level: Number(r.level ?? 0),
    };
  });
}

function mapSummaryRecord(raw: unknown): XinlingPartSummary {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    mpn: String(r.mpn ?? ""),
    value: String(r.Value ?? r.value ?? ""),
    manufacturer: String(r.manufacturer ?? ""),
    manufacturerId: String(r.manufacturer_id ?? r.manufacturerId ?? ""),
    category: String(r.category ?? ""),
    categoryId: String(r.category_id ?? r.categoryId ?? ""),
    package: String(r.package || r.pkg || ""),
    description: String(r.Description ?? r.description ?? ""),
    image: normalizeAssetUrl(typeof r.image === "string" ? r.image : ""),
    sku: String(r.sku ?? ""),
    datasheet: normalizeAssetUrl(
      typeof r.Datasheet === "string"
        ? r.Datasheet
        : typeof r.datasheet === "string"
          ? r.datasheet
          : "",
    ),
    footprintFileUrl: normalizeAssetUrl(
      typeof r.footprintFileUrl === "string" ? r.footprintFileUrl : "",
    ),
    footprintName: String(r.footprintName ?? ""),
    strHtml: String(r.strHtml ?? ""),
    attrs: Array.isArray(r.attrs) ? r.attrs : [],
  };
}

/** Search Xinling parts via paginated queryPage endpoint. */
export async function searchXinlingParts(
  params: XinlingSearchParams,
  opts: XinlingClientOptions = {},
): Promise<XinlingSearchResult> {
  const desc = String(params.desc ?? "").trim();
  if (!desc) {
    throw boardError(400, "desc query is required");
  }
  const pageNum =
    params.pageNum !== undefined && Number.isInteger(params.pageNum) && params.pageNum >= 1
      ? params.pageNum
      : 1;
  const pageSize =
    params.pageSize !== undefined &&
    Number.isInteger(params.pageSize) &&
    params.pageSize >= 1 &&
    params.pageSize <= 50
      ? params.pageSize
      : 10;

  const body: Record<string, unknown> = { desc, pageNum, pageSize };
  if (params.cateId !== undefined && Number.isInteger(params.cateId)) {
    body.cateId = params.cateId;
  }
  if (Array.isArray(params.mfgList) && params.mfgList.length > 0) {
    body.mfgList = params.mfgList;
  }

  const json = await requestXinlingJson(
    "/openapi/products/elecfans/queryPage",
    { method: "POST", body },
    opts,
  );
  const dataObj =
    json.data && typeof json.data === "object" && !Array.isArray(json.data)
      ? (json.data as Record<string, unknown>)
      : null;
  const rawList = Array.isArray(json.result)
    ? json.result
    : Array.isArray(dataObj?.records)
      ? dataObj!.records
      : [];
  const records = rawList.map(mapSummaryRecord);
  const total = Number(json.total ?? dataObj?.total ?? records.length);
  const pages = Number(json.pages ?? dataObj?.pages ?? Math.max(1, Math.ceil(total / pageSize)));
  const current = Number(json.pageNum ?? dataObj?.current ?? pageNum);
  const size = Number(json.pageSize ?? dataObj?.size ?? pageSize);
  return { total, pages, pageNum: current, pageSize: size, records };
}

function parseCadUrlList(rawList: unknown[]): XinlingCadAssets {
  const cad: XinlingCadAssets = {
    footprintUrl: "",
    footprintName: "",
    symbolUrl: "",
    symbolName: "",
    stepUrl: "",
    stepName: "",
  };
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const type = String(entry.type ?? "").toLowerCase();
    const fileUrl = normalizeAssetUrl(typeof entry.fileUrl === "string" ? entry.fileUrl : "");
    const fileName = String(entry.fileName ?? "");
    if (!fileUrl) continue;
    if (type === "footprint" && !cad.footprintUrl) {
      cad.footprintUrl = fileUrl;
      cad.footprintName = fileName;
    } else if (type === "symbol" && !cad.symbolUrl) {
      cad.symbolUrl = fileUrl;
      cad.symbolName = fileName;
    } else if ((type === "3d" || /\.st(?:e)?p$/i.test(fileUrl)) && !cad.stepUrl) {
      cad.stepUrl = fileUrl;
      cad.stepName = fileName;
    }
  }
  return cad;
}

/** Query full part details (including E-CAD footprint, symbol, and 3D STEP URLs). */
export async function getXinlingPartDetail(
  query: XinlingDetailQuery,
  opts: XinlingClientOptions = {},
): Promise<XinlingPartDetail> {
  const strHtml = String(query.strHtml ?? "").trim();
  const mfgMpnCode = String(query.mfgMpnCode ?? "").trim();
  const mfgId = String(query.manufacturer_id ?? "").trim();
  const mpn = String(query.mpn ?? "").trim();

  let json: Record<string, unknown>;
  if (strHtml) {
    json = await requestXinlingJson(
      `/openapi/products/elecfans/detail/${encodeURIComponent(strHtml)}`,
      { method: "POST", body: {} },
      opts,
    );
  } else if (mfgMpnCode || (mfgId && mpn)) {
    json = await requestXinlingJson(
      "/openapi/products/elecfans/detail",
      {
        method: "POST",
        body: mfgMpnCode ? { mfgMpnCode } : { manufacturer_id: mfgId, mpn },
      },
      opts,
    );
  } else {
    throw boardError(400, "strHtml, mfgMpnCode, or (manufacturer_id and mpn) is required");
  }

  const raw = json.result ?? json.data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw boardError(404, "Xinling part detail not found");
  }
  const d = raw as Record<string, unknown>;
  const cadUrlList = Array.isArray(d.cadUrlList) ? d.cadUrlList : [];
  return {
    leaderPartId: String(d.leaderPartId ?? ""),
    mfgId: String(d.mfgId ?? d.manufacturer_id ?? mfgId),
    mfg: String(d.mfg ?? d.manufacturer ?? ""),
    mpn: String(d.mpn ?? mpn),
    description: String(d.description ?? d.Description ?? ""),
    datasheet: normalizeAssetUrl(typeof d.datasheet === "string" ? d.datasheet : ""),
    image: normalizeAssetUrl(typeof d.image === "string" ? d.image : ""),
    lifecycle: String(d.lifecycle ?? ""),
    strHtml,
    cateList: Array.isArray(d.cateList) ? d.cateList : [],
    supplyChainVOList: Array.isArray(d.supplyChainVOList) ? d.supplyChainVOList : [],
    groupAttrInfoVOList: Array.isArray(d.groupAttrInfoVOList) ? d.groupAttrInfoVOList : [],
    fileInfoVOList: Array.isArray(d.fileInfoVOList) ? d.fileInfoVOList : [],
    imageInfoVOList: Array.isArray(d.imageInfoVOList) ? d.imageInfoVOList : [],
    cadUrlList,
    cad: parseCadUrlList(cadUrlList),
  };
}

function safeExtForUrl(urlStr: string): string {
  try {
    const ext = path.extname(new URL(urlStr).pathname);
    return /^\.[a-z0-9_]{1,12}$/i.test(ext) ? ext.toLowerCase() : ".bin";
  } catch {
    return ".bin";
  }
}

/** Download an asset URL (`http:`/`https:`) with content-addressed disk caching. */
export async function fetchXinlingAsset(
  rawUrl: string,
  opts: XinlingClientOptions & { maxBytes?: number; isStep?: boolean } = {},
): Promise<Buffer> {
  const url = normalizeAssetUrl(rawUrl);
  if (!url) {
    throw boardError(400, "invalid Xinling asset URL: " + rawUrl);
  }
  const { cacheDir, timeoutMs, fetchImpl } = resolveClientConfig(opts);
  const ext = safeExtForUrl(url);
  const isStep = opts.isStep || ext === ".step" || ext === ".stp";
  const maxBytes = opts.maxBytes ?? (isStep ? MAX_STEP_BYTES : MAX_FOOTPRINT_BYTES);
  const hash = crypto.createHash("sha256").update(url).digest("hex");
  const cachePath = path.join(cacheDir, `${hash}${ext}`);

  try {
    if (fs.existsSync(cachePath)) {
      const cached = fs.readFileSync(cachePath);
      if (cached.length > 0 && cached.length <= maxBytes) {
        return cached;
      }
    }
  } catch {
    // Ignore cache read failures and fetch fresh.
  }

  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw boardError(
      503,
      `Failed to download Xinling asset ${url}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    throw boardError(503, `Xinling asset HTTP ${res.status}: ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) {
    throw boardError(503, `Xinling asset is empty: ${url}`);
  }
  if (buf.length > maxBytes) {
    throw boardError(400, `Xinling asset exceeds size limit (${buf.length} bytes): ${url}`);
  }

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, cachePath);
  } catch {
    // Best-effort cache write; read-only filesystems stay functional.
  }
  return buf;
}

function pickBestCandidate(
  records: XinlingPartSummary[],
  query: XinlingResolveQuery,
): XinlingPartSummary | null {
  const withFp = records.filter((r) => Boolean(r.footprintFileUrl));
  if (!withFp.length) return null;
  const mpnLower = String(query.mpn ?? "").trim().toLowerCase();
  if (mpnLower) {
    const exactMpn = withFp.find((r) => r.mpn.trim().toLowerCase() === mpnLower);
    if (exactMpn) return exactMpn;
  }
  const pkgLower = String(query.package ?? "").trim().toLowerCase();
  if (pkgLower) {
    const exactPkg = withFp.find((r) => r.package.trim().toLowerCase() === pkgLower);
    if (exactPkg) return exactPkg;
  }
  return withFp[0];
}

async function decodeDownloadedFootprint(
  buf: Buffer,
  url: string,
): Promise<{ kicadMod?: string; fptXml: string; warnings: Array<{ message: string; line?: number; column?: number }> }> {
  let rawBuf = buf;
  let ext = safeExtForUrl(url);
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const jszipMod = await import("jszip");
    const JSZip = ((jszipMod as { default?: unknown }).default || jszipMod) as typeof import("jszip");
    const zip = await JSZip.loadAsync(buf);
    const entries = Object.values(zip.files).filter((f) => !f.dir);
    const target =
      entries.find((f) => f.name.toLowerCase().endsWith(".kicad_mod")) ||
      entries.find((f) => f.name.toLowerCase().endsWith(".fpt"));
    if (!target) {
      throw boardError(400, "Xinling footprint archive contains no .kicad_mod or .fpt file");
    }
    rawBuf = await target.async("nodebuffer");
    ext = path.extname(target.name).toLowerCase();
  }
  const text = rawBuf.toString("utf8");
  if (ext === ".fpt" || (!ext.includes("kicad") && /^\s*<Footprint[\s>]/i.test(text))) {
    return { fptXml: text, warnings: [] };
  }
  const conv = convertFootprint(text, { lenient: true, lenientCourtyard: true });
  return { kicadMod: text, fptXml: conv.xml, warnings: conv.warnings };
}

/** Search/fetch a Xinling part's footprint (converted to FPT XML) and optional 3D STEP model. */
export async function resolveXinlingPartAssets(
  query: XinlingResolveQuery,
  opts: XinlingClientOptions = {},
): Promise<ResolvedXinlingAssets> {
  const includeStep = query.includeStep !== false;
  let mpn = String(query.mpn ?? "").trim();
  let value = "";
  let manufacturer = "";
  let pkg = String(query.package ?? "").trim();
  let description = "";
  let datasheet = "";
  let strHtml = String(query.strHtml ?? "").trim();
  let footprintUrl = "";
  let footprintName = "";
  let stepUrl = "";
  let stepName = "";

  if (strHtml || query.mfgMpnCode || (query.manufacturerId && mpn)) {
    const detail = await getXinlingPartDetail(
      {
        ...(strHtml ? { strHtml } : {}),
        ...(query.mfgMpnCode ? { mfgMpnCode: query.mfgMpnCode } : {}),
        ...(query.manufacturerId ? { manufacturer_id: query.manufacturerId } : {}),
        ...(mpn ? { mpn } : {}),
      },
      opts,
    );
    mpn = detail.mpn || mpn;
    manufacturer = detail.mfg;
    description = detail.description;
    datasheet = detail.datasheet;
    footprintUrl = detail.cad.footprintUrl;
    footprintName = detail.cad.footprintName;
    stepUrl = detail.cad.stepUrl;
    stepName = detail.cad.stepName;
  } else {
    const desc = mpn || String(query.desc ?? "").trim() || pkg;
    if (!desc) {
      throw boardError(400, "Xinling lookup requires strHtml, mpn, desc, or package");
    }
    const page = await searchXinlingParts({ desc, pageNum: 1, pageSize: 10 }, opts);
    const chosen = pickBestCandidate(page.records, query);
    if (!chosen) {
      throw boardError(404, `No Xinling footprint found for "${desc}"`);
    }
    mpn = chosen.mpn || mpn;
    value = chosen.value;
    manufacturer = chosen.manufacturer;
    pkg = chosen.package || pkg;
    description = chosen.description;
    datasheet = chosen.datasheet;
    strHtml = chosen.strHtml;
    footprintUrl = chosen.footprintFileUrl;
    footprintName = chosen.footprintName;

    if (includeStep && strHtml) {
      try {
        const detail = await getXinlingPartDetail({ strHtml }, opts);
        if (detail.cad.footprintUrl) {
          footprintUrl = detail.cad.footprintUrl;
          footprintName = detail.cad.footprintName || footprintName;
        }
        stepUrl = detail.cad.stepUrl;
        stepName = detail.cad.stepName;
        datasheet = detail.datasheet || datasheet;
        description = detail.description || description;
      } catch {
        // Non-fatal: footprint URL from queryPage is still usable.
      }
    }
  }

  if (!footprintUrl) {
    throw boardError(404, `Xinling part ${mpn || strHtml} has no footprint URL`);
  }

  const fpBuf = await fetchXinlingAsset(footprintUrl, opts);
  const decoded = await decodeDownloadedFootprint(fpBuf, footprintUrl);
  const warnings: Array<{ message: string; line?: number; column?: number }> = [
    ...decoded.warnings,
  ];

  let stepBytes: Buffer | undefined;
  if (includeStep && stepUrl) {
    try {
      stepBytes = await fetchXinlingAsset(stepUrl, { ...opts, isStep: true });
    } catch (err) {
      warnings.push({
        message: `3D STEP fetch skipped: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return {
    part: {
      mpn,
      value,
      manufacturer,
      package: pkg,
      description,
      datasheet,
      strHtml,
      footprintName: footprintName || mpn || pkg,
      footprintUrl,
      stepUrl,
    },
    ...(decoded.kicadMod ? { kicadMod: decoded.kicadMod } : {}),
    fptXml: decoded.fptXml,
    ...(stepBytes ? { stepBytes, stepName: stepName || mpn || footprintName } : {}),
    warnings,
  };
}
