import type { AltiumBoard, AltiumPad } from "../types.js";

/**
 * 对焊盘求阻焊或钢网规则的作用域。只接受完整谓词、同级 Or 链和 IsPad And (Or 链)。
 * 对非焊盘调用者无效。未知语法使整条作用域不匹配，不能用已匹配的前缀决定优先级。
 */
export function padRuleMatches(board: AltiumBoard, pad: AltiumPad, expression: string): boolean {
  let scope = expression.trim();
  while (scope.startsWith("(") && scope.endsWith(")")) scope = scope.slice(1, -1).trim();
  if (/^(?:IsPad|Not\s+IsVia)$/i.test(scope)) return true;
  const owner = board.comps[pad.compIndex];
  const ref = owner?.refdes.trim().toUpperCase();
  // 旧式等号右侧只接受独立位号。包含空格或运算符时不得截取第一个词。
  const equal = /^Component\s*=\s*([A-Za-z0-9_.-]+)$/i.exec(scope);
  if (equal) return !!ref && ref === equal[1]!.toUpperCase();
  const group = /^IsPad\s+And\s*\(([\s\S]*)\)$/i.exec(scope);
  if (group) scope = group[1]!.trim();
  // 引号内的 Or 是名称的一部分，两个连续的单引号表示名称里的一个单引号。
  const term = /(InComponentClass|InPadClass|InComponent|HasFootprint|InNet)\s*\(\s*'((?:[^']|'')+)'\s*\)/iy;
  const or = /\s+Or\s+/iy;
  let matched = false;
  for (;;) {
    const m = term.exec(scope);
    if (!m) return false;
    const name = m[2]!.replace(/''/g, "'").toUpperCase();
    switch (m[1]!.toLowerCase()) {
      case "incomponentclass": matched ||= !!ref && !!board.componentClasses?.get(name)?.has(ref); break;
      case "inpadclass": {
        // 成员使用位号和原焊盘编号组成的完整键，编号自身可以包含连字符。
        const pin = pad.name.trim().toUpperCase();
        matched ||= !!board.padClasses?.supers.has(name) ||
          (!!ref && !!pin && !!board.padClasses?.members.get(name)?.has(ref + "-" + pin));
        break;
      }
      case "incomponent": matched ||= ref === name; break;
      case "hasfootprint": matched ||= owner?.pattern.trim().toUpperCase() === name; break;
      case "innet": matched ||= pad.netName.trim().toUpperCase() === name; break;
    }
    if (term.lastIndex === scope.length) return matched;
    or.lastIndex = term.lastIndex;
    if (!or.test(scope)) return false;
    term.lastIndex = or.lastIndex;
  }
}
