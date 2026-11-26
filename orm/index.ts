/**
 * lite ORM 对外入口（codec + generated + load）。
 */
export * from "./codec/plainText";
export * from "./generated";
export { loadHqpcbx, openHqpcb, loadProject } from "./load";
export type { ProjectTables } from "./load";
