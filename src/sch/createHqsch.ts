/**
 * 新建空白 HQSch（version-4 sexpr），对齐 yuanlitu WorkSpaceSession::NewProject：
 * SCHEMATIC1 / PAGE1 + 空 cache，无器件/导线。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type PaperPreset = {
  paper: string;
  metric: 0 | 1;
  p2p: number;
  /** sizeinfo.w / h：英制 mil，公制 µm（mm×1000） */
  w: number;
  h: number;
};

/** 与华秋页框模板常用尺寸一致；默认 B（英制）。 */
export const PAPER_PRESETS: Record<string, PaperPreset> = {
  A: { paper: "A", metric: 0, p2p: 100, w: 11000, h: 8500 },
  B: { paper: "B", metric: 0, p2p: 100, w: 15200, h: 9700 },
  C: { paper: "C", metric: 0, p2p: 100, w: 22000, h: 17000 },
  D: { paper: "D", metric: 0, p2p: 100, w: 32200, h: 20200 },
  E: { paper: "E", metric: 0, p2p: 100, w: 44000, h: 34000 },
  A4: { paper: "A4", metric: 1, p2p: 2540, w: 297000, h: 210000 },
  A3: { paper: "A3", metric: 1, p2p: 2540, w: 420000, h: 297000 },
  A2: { paper: "A2", metric: 1, p2p: 2540, w: 594000, h: 420000 },
  A1: { paper: "A1", metric: 1, p2p: 2540, w: 841000, h: 594000 },
  A0: { paper: "A0", metric: 1, p2p: 2540, w: 1189000, h: 841000 },
};

export type CreateHqschOpts = {
  /** 输出绝对路径，须以 .hqsch / .HQSch 结尾 */
  hqsch: string;
  overwrite?: boolean;
  schematic?: string;
  page?: string;
  /** A–E / A4–A0，默认 B */
  paper?: string;
};

export type CreateHqschResult = {
  hqsch: string;
  schematic: string;
  page: string;
  paper: string;
  bytes: number;
};

function q(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function normalizeSchName(raw: string | undefined, fallback: string): string {
  const s = String(raw || "")
    .trim()
    .replace(/[^\w.\-+]/g, "_");
  return s || fallback;
}

export function resolvePaper(paperRaw?: string): PaperPreset {
  const key = String(paperRaw || "B")
    .trim()
    .toUpperCase();
  const preset = PAPER_PRESETS[key];
  if (!preset) {
    throw new Error(
      "unsupported paper " +
        JSON.stringify(paperRaw) +
        " (use A–E or A4–A0)"
    );
  }
  return preset;
}

/** 空白 `(page …)` 块文本（不含 schematic 包装）。 */
export function buildEmptyPageBlock(
  pageName: string,
  opts?: { paper?: string; indent?: string }
): string {
  const page = normalizeSchName(pageName, "PAGE1");
  const paper = resolvePaper(opts?.paper);
  const pad = opts?.indent ?? "    ";
  const now = new Date();
  const date = now.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "2-digit",
  });
  const time = now.toTimeString().slice(0, 8);
  const lines = [
    pad + "(page " + q(page),
    pad + "  (tbvis 0) (bdvis 1) (gridvis 1)",
    pad +
      "  (sizeinfo (metric " +
      paper.metric +
      ") (p2p " +
      paper.p2p +
      ") (h " +
      paper.h +
      ") (w " +
      paper.w +
      "))",
    pad + "  (pagesize " + q(paper.paper) + ")",
    pad + "  (outer_m 0 0 1)",
    pad + "  (outer_ls 0) (outer_lw 0) (outer_vis 1)",
    pad + "  (inner_m 0 0 1)",
    pad + "  (inner_ls 0) (inner_lw 0) (inner_vis 0)",
    pad + "  (fid 0)",
    pad + "  (grid 0) (al 1) (doc_al 1)",
    pad + "  (hcnt 5) (hw 2.54) (hchar 0) (hvis 1) (hasc 0) (hsty 0) (hsep 0)",
    pad + "  (vcnt 4) (vw 2.54) (vchar 1) (vvis 1) (vasc 0) (vsty 0) (vsep 0)",
    pad + '  (datetime "' + date + '" ' + time + ' "' + date + '" ' + time + ")",
    pad + ")",
  ];
  return lines.join("\n") + "\n";
}

/** 生成空白 HQSch 全文（不写盘）。 */
export function buildEmptyHqschText(opts: {
  dsnPath: string;
  schematic?: string;
  page?: string;
  paper?: string;
}): string {
  const schematic = normalizeSchName(opts.schematic, "SCHEMATIC1");
  const page = normalizeSchName(opts.page, "PAGE1");
  const paper = resolvePaper(opts.paper);
  const dsn = String(opts.dsnPath || "").replace(/\\/g, "/");
  const now = new Date();
  const date = now.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "2-digit",
  });
  const time = now.toTimeString().slice(0, 8);

  return [
    "(hqsch (version 4) (encoding utf-8)",
    "  (dtype \"\") (pwd \"\") (obj SCHEMATIC) (root " + q(schematic) + ")",
    "  (dsnpath " + q(dsn) + ") (errmsg \"\")",
    '  (pagenum 1) (loopsch "") (looppage "") (loopocc "") (loopguid 0)',
    "  (ftable",
    "    (f 0 (cs 0) (esc 0) (h 10) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 1 (cs 0) (esc 0) (h 12) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 2 (cs 0) (esc 0) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 3 (cs 0) (esc 0) (h 6) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 4 (cs 0) (esc 0) (h 7) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 5 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 6 (cs 0) (esc 2700) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 8 (cs 0) (esc 900) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "  )",
    "  (cache",
    "  )",
    "  (schematic " + q(schematic),
    "    (maxid 0)",
    "    (page " + q(page),
    "      (tbvis 0) (bdvis 1) (gridvis 1)",
    "      (sizeinfo (metric " +
      paper.metric +
      ") (p2p " +
      paper.p2p +
      ") (h " +
      paper.h +
      ") (w " +
      paper.w +
      "))",
    "      (pagesize " + q(paper.paper) + ")",
    "      (outer_m 0 0 1)",
    "      (outer_ls 0) (outer_lw 0) (outer_vis 1)",
    "      (inner_m 0 0 1)",
    "      (inner_ls 0) (inner_lw 0) (inner_vis 0)",
    "      (fid 0)",
    "      (grid 0) (al 1) (doc_al 1)",
    "      (hcnt 5) (hw 2.54) (hchar 0) (hvis 1) (hasc 0) (hsty 0) (hsep 0)",
    "      (vcnt 4) (vw 2.54) (vchar 1) (vvis 1) (vasc 0) (vsty 0) (vsep 0)",
    '      (datetime "' + date + '" ' + time + ' "' + date + '" ' + time + ")",
    "    )",
    "  )",
    ")",
    "",
  ].join("\n");
}

/** 写出空白 .HQSch；默认不覆盖已有文件。 */
export function createEmptyHqsch(opts: CreateHqschOpts): CreateHqschResult {
  const hqsch = path.resolve(String(opts.hqsch || "").trim());
  if (!hqsch) throw new Error("missing hqsch / path");
  if (path.extname(hqsch).toLowerCase() !== ".hqsch") {
    throw new Error("output must end with .hqsch / .HQSch: " + hqsch);
  }
  if (!opts.overwrite && fs.existsSync(hqsch)) {
    throw new Error("output exists (pass overwrite: true): " + hqsch);
  }
  const schematic = normalizeSchName(opts.schematic, "SCHEMATIC1");
  const page = normalizeSchName(opts.page, "PAGE1");
  const paper = resolvePaper(opts.paper);
  const text = buildEmptyHqschText({
    dsnPath: hqsch,
    schematic,
    page,
    paper: paper.paper,
  });
  fs.mkdirSync(path.dirname(hqsch), { recursive: true });
  const tmp = hqsch + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8" });
    fs.renameSync(tmp, hqsch);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* already renamed */
    }
  }
  return {
    hqsch,
    schematic,
    page,
    paper: paper.paper,
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

/** 只读时建议的另存文件名，保留 .HQSch 后缀。 */
export function saveAsSchFileName(filePath: string): string {
  const base = path.basename(filePath).replace(/\.hqsch$/i, "") || "schematic";
  return base + "_另存.HQSch";
}

export function readonlySchSaveMessage(filePath: string): string {
  return (
    "源文件为只读，不能保存。可以另存为 " + saveAsSchFileName(filePath) + "。"
  );
}

/**
 * 通过临时文件替换目标路径，避免原地截断。
 * 会话保存传入最新内存快照，独立文件调用默认复制源文件。
 */
export function saveHqschFile(
  source: string,
  destination: string,
  snapshot?: string
): { path: string; bytes: number } {
  const src = path.resolve(source);
  const dest = path.resolve(destination);
  if (path.extname(src).toLowerCase() !== ".hqsch") {
    throw new Error("save requires a .hqsch / .HQSch source");
  }
  if (path.extname(dest).toLowerCase() !== ".hqsch") {
    throw new Error("destination must end with .hqsch / .HQSch");
  }
  if (!fs.existsSync(src)) {
    throw new Error("schematic not found: " + src);
  }
  const text = snapshot ?? fs.readFileSync(src, "utf8");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8" });
    fs.renameSync(tmp, dest);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* already renamed */
    }
  }
  return { path: dest, bytes: fs.statSync(dest).size };
}
