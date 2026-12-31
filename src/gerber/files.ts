/** V5 的 Gerber 扩展名，另含 lite 出片使用的内层、电源层与钻孔命名。 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import filmHeader = require("./signature.js");

export const filmName = /\.(?:gbr|ger|gerber|pho|art|g[bt][losmp]\d*|gc[bt]\d+|gko|gml|gm\d+|gp?\d+|drl|xln|ncd|nc)$|(?:^|[/\\_.-])(?:nc[_-]?)?drill[\w.-]*\.txt$/i;
export const archiveName = /\.zip$/i;
export const maxInputBytes = 128 * 1024 * 1024;
const maxLayers = 256;

export interface FilmSource {
  name: string;
  read: () => Promise<Buffer>;
}

export interface FilmSet {
  title: string;
  selected?: string;
  files: FilmSource[];
}

// AD 的数字层、Allegro 自定义 film 名称没有统一后缀。只探测普通文件开头，跳过无关文档。
const headerBytes = 8192;
function localFilm(file: string) {
  if (filmName.test(file)) return true;
  if (archiveName.test(file)) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.allocUnsafe(headerBytes);
    return filmHeader(buf.toString("latin1", 0, fs.readSync(fd, buf, 0, headerBytes, 0)));
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** 只读取当前目录的普通层文件。跳过链接、子目录和系统生成的资源分支。 */
function siblings(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && !e.name.startsWith(".") && localFilm(path.join(dir, e.name)))
    .map(e => e.name);
}

export function isGerberInput(file: string): boolean {
  if (filmName.test(file) || archiveName.test(file)) return true;
  if (!file) return false;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat?.isDirectory() ? siblings(file).length > 0 : !!stat?.isFile() && localFilm(file);
}

/** 归档和 HTTP 上传共用实际字节上限，不能仅相信 ZIP 中的长度声明。 */
export async function boundedRead(stream: AsyncIterable<Uint8Array>, limit: number) {
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw Error("Gerber 输入超过 128 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// JSZip 的 nodeStream 基于旧版 readable-stream，使用事件累计解压量。
async function archiveFiles(source: FilmSource): Promise<FilmSet> {
  const zip = await JSZip.loadAsync(await source.read());
  const files: FilmSource[] = [];
  let remaining = maxInputBytes;
  let probeBudget = maxInputBytes;
  for (const item of Object.values(zip.files)) {
    if (item.dir || archiveName.test(item.name) || /(^|\/)(?:__MACOSX\/|\.)/.test(item.name)) continue;
    // 层名仅用于显示，不解压到文件系统。同名但不同目录的层保留完整相对路径。
    const read = (probe = false) => new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = item.nodeStream("nodebuffer");
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
      stream.on("data", (chunk: Buffer) => {
        // 探测会在首块暂停，正式读取才扣图层预算；两者分别限额，避免重复计入同一文件。
        if (probe) probeBudget -= chunk.length;
        else remaining -= chunk.length;
        if (remaining < 0 || probeBudget < 0) {
          stream.pause();
          reject(Error("Gerber ZIP 解压后超过 128 MiB"));
        } else if (probe && chunk.length) {
          stream.pause();
          resolve(chunk.subarray(0, headerBytes));
        } else chunks.push(chunk);
      });
    });
    if (filmName.test(item.name) || filmHeader((await read(true)).toString("latin1"))) {
      files.push({ name: item.name, read });
      if (files.length > maxLayers) throw Error("Gerber 图层数量超过 " + maxLayers);
    }
  }
  return { title: path.parse(source.name).name, files };
}

/** 浏览器只能读取用户明确选择的文件。ZIP 内不递归加载其他压缩包。 */
export async function openFilms(sources: FilmSource[], title?: string, selected?: string): Promise<FilmSet> {
  const archives = sources.filter(s => archiveName.test(s.name));
  if (archives.length && sources.length !== 1) throw Error("请单独打开一个 Gerber ZIP");
  const files: FilmSource[] = [];
  // 上传的非标准名称仍需服务器验证。复用本次读取的内容，不重复消耗输入预算。
  if (!archives.length) for (const source of sources) {
    if (filmName.test(source.name)) files.push(source);
    else {
      const data = await source.read();
      if (filmHeader(data.toString("latin1", 0, headerBytes))) files.push({ name: source.name, read: async () => data });
    }
  }
  const set = archives.length ? await archiveFiles(archives[0]) : {
    title: title || path.parse(sources[0]?.name || "Gerber").name,
    selected, files,
  };
  if (!set.files.length) throw Error("未找到 Gerber 或钻孔文件");
  if (set.files.length > maxLayers) throw Error("Gerber 图层数量超过 " + maxLayers);
  set.files.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  return set;
}

/** 与 V5 一致，打开一个层时装入同目录其他层，保留用户指定的活动层。 */
export async function openGerberPath(input: string): Promise<FilmSet> {
  if (!input?.trim()) throw Error("缺少 Gerber 路径");
  const file = path.resolve(input);
  const stat = await fs.promises.stat(file);
  const dir = stat.isDirectory() ? file : path.dirname(file);
  const selected = stat.isFile() ? path.basename(file) : undefined;
  if (!stat.isDirectory() && (!selected || !isGerberInput(file))) throw Error("不支持的 Gerber 文件");
  const zip = selected && archiveName.test(selected);
  const names = zip ? [selected] : siblings(dir);
  if (selected && !names.includes(selected)) {
    // macOS 文件名大小写可与目录项不同，不能因此重复加载。
    const actual = names.find(n => n.toLowerCase() === selected.toLowerCase());
    if (actual) names[names.indexOf(actual)] = selected;
    else names.push(selected);
  }
  let remaining = maxInputBytes;
  const sources = names.map(name => ({
    name,
    async read() {
      const data = await boundedRead(fs.createReadStream(path.join(dir, name)), remaining);
      remaining -= data.length;
      return data;
    },
  }));
  return openFilms(sources, selected ? path.parse(selected).name : path.basename(dir), selected);
}
