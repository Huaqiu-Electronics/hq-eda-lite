import { createHash } from "node:crypto";

// clipper2-wasm 0.4.0 的 UMD clipper2z.wasm。此版本把 BuildIntersectList 内联到
// ExecuteInternal。仅对这一个已核对的构建生成内存副本，绝不按包版本猜测指令布局。
const supported = "429e866b4d7813cabfa7d31e6650825343109fb7d7a1702c533e8597573449ec";

// WASM 无符号 LEB128，用于 section 长度、函数体长度和 call 索引。
function leb(value: number): number[] {
  return value < 128 ? [value] : [(value & 127) | 128, ...leb(value >>> 7)];
}

/** 对并集、差集和交集使用相同的稳定归并快路径。沿用原 TopX、边表、交点构造及交点处理顺序。
 * 在原有的 curr_x 写回循环里检测相邻逆序：
 *   0 处 → 无交点，跳过排序。
 *   1 处 → 仅当交换这对边即可全局有序，才直接调用原 AddNewIntersectNode。
 *   其他 → 未动过 SEL 和交点表，照常执行整段原始归并。
 * SEL 是本次排序的临时链表，排序后只消费交点表，不用 SEL 更新 AEL。
 */
export function scanbeamModule(wasm: Buffer): Buffer | undefined {
  if (createHash("sha256").update(wasm).digest("hex") !== supported) return;
  const slice = (start: number, end?: number) => wasm.subarray(start, end);
  // 函数 69 的局部变量和 Active 字段。额外局部变量追加在原来的 0..22 后。
  const self = 0, edge = 1, cursor = 4, head = 7, x = 17, y = 19;
  const previousX = 23, right = 24, left = 25, neighbor = 26;
  const firstTop = 27, afterTop = 28;
  const get = (i: number) => [0x20, i], set = (i: number) => [0x21, i], tee = (i: number) => [0x22, i];
  const load32 = (offset: number) => [0x28, 2, offset];
  const currX = [0x29, 3, 48], prev = load32(80), next = load32(84);
  const block = [0x02, 0x40], condition = [0x04, 0x40], end = 0x0b;
  const branchIf = (depth: number) => [0x0d, depth];
  const zero = [0x41, 0], many = [0x41, 0x7f]; // i32.const 0 / -1，均非有效 Active 地址
  const minX = [0x42, ...Array(9).fill(0x80), 0x7f]; // i64.const INT64_MIN
  const lt64 = 0x53, gt64 = 0x55, eq32 = 0x46, eqz = 0x45, select = 0x1b;
  const group = (...items: (number | number[])[]) => Buffer.from(items.flat());
  // 文件偏移取自此构建的 WebAssembly 反汇编。截取的循环和归并段均为完整结构化指令块。
  const codeSize = 1711, codeStart = 1714, codeLength = 189714;
  const functionSize = 17182, start = 17184, length = 8804, firstInstruction = 17191;
  const adjust = 22204, topX = 22237, afterStore = 22315, merge = 22320, merged = 22786;
  const reset = 22169, atTop = 22254, topHead = 23299, topLoop = 23311;
  const body = Buffer.concat([
    group(5), slice(start + 1, firstInstruction), group(1, 0x7e, 5, 0x7f),
    slice(firstInstruction, reset), group(zero, set(firstTop), zero, set(afterTop)), slice(reset, adjust),
    // AEL 在归并前不变。先只沿 nextInAEL 更新 curr_x，避免每条边写三次临时链接。
    group(block, block, zero, set(right), minX, set(previousX), get(head), set(afterTop)),
    slice(adjust, adjust + 2), group(get(cursor), tee(edge), next, set(cursor)),
    // 复用 TopX 的 top.y == y 分支，记下本高度第一个和最后一个到顶的 Active。
    slice(topX, atTop), group(condition, get(firstTop), get(edge), get(firstTop), select,
      set(firstTop), get(cursor), set(afterTop), 0x0c, 1, end), slice(atTop + 2, afterStore),
    group(get(x), get(previousX), lt64, condition,
      many, get(edge), get(right), select, set(right), end, get(x), set(previousX)),
    slice(afterStore, merge),
    group(get(right), eqz, branchIf(1), zero, set(firstTop), zero, set(afterTop), get(right), many, eq32, branchIf(0),
      // 左邻 <= right.x 且 left.x <= 右邻，才恰有一个逆序对。相等时稳定排序不换序。
      get(right), prev, tee(left), prev, tee(neighbor), condition,
        get(neighbor), currX, get(right), currX, gt64, branchIf(1), end,
      get(right), next, tee(neighbor), condition,
        get(left), currX, get(neighbor), currX, gt64, branchIf(1), end,
      get(self), get(left), get(right), get(y), 0x10, leb(213), // AddNewIntersectNode
      0x0c, 1, end),
    // 只有需要完整归并时才从原表头重放 SEL 链接写入，不重复计算 TopX。
    group(get(head), set(cursor)), slice(adjust, topX), slice(afterStore, merged), group(end),
    // 没有逆序时，AEL 顺序不变，两端未到顶的边已写入本高度的精确 TopX。
    // 保存末个到顶边的后继，避免 DoMaxima 删除末个边后仍遍历尾部。
    // 本高度无顶点时后继即表头，整个循环为空。交点和单边仍走原循环。
    slice(merged, topHead), group(get(firstTop)), slice(topHead, topHead + 5),
    group(get(firstTop), select), slice(topHead + 5, topLoop),
    group(get(edge), get(afterTop), eq32, branchIf(1)), slice(topLoop, start + length),
  ]);
  const result = Buffer.concat([
    slice(0, codeSize), Buffer.from(leb(codeLength + body.length - length)),
    slice(codeStart, functionSize), Buffer.from(leb(body.length)), body, slice(start + length),
  ]);
  const runtime = globalThis as typeof globalThis & { WebAssembly: { validate(bytes: Uint8Array): boolean } };
  return runtime.WebAssembly.validate(result) ? result : undefined;
}
