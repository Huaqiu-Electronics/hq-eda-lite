import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

/** 分块解码 HQPCBX。UTF-8 字符和 CRLF 都可能跨块，行内容交给现有字段解析器。 */
export function* textLines(file: string, blockBytes = 1024 * 1024) {
  const block = Buffer.allocUnsafe(blockBytes);
  const decoder = new StringDecoder("utf8");
  const fd = fs.openSync(file, "r");
  try {
    let carry = "";
    for (;;) {
      const n = fs.readSync(fd, block, 0, block.length, null);
      if (!n) break;
      const text = decoder.write(block.subarray(0, n));
      // 只拆本次读取的完整行，超长 BLOB 的前缀不重复扫描。
      const parts = text.split("\n");
      const tail = parts.pop()!;
      if (!parts.length) {
        carry += tail;
        continue;
      }
      parts[0] = carry + parts[0];
      for (const line of parts) yield line.endsWith("\r") ? line.slice(0, -1) : line;
      carry = tail;
    }
    yield carry + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}
