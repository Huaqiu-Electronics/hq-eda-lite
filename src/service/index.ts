/**
 * 服务层导出。ConstraintsService 以 JS 实现（对齐 V5 C++），经此入口供 TS 侧引用。
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const constraints = require("./ConstraintsService");

export const ConstraintsService = constraints.ConstraintsService;
export const GlobalKeyType = constraints.GlobalKeyType;
export const TABLES = constraints.TABLES;
export const NetMemberText = constraints.NetMemberText;
