/**
 * lite ORM 对外入口（codec + generated + load）。
 * generated/ 由数据字典覆盖；业务只经本入口访问表/列元数据。
 */
export * from "./codec/plainText";
export * from "./generated";
export { loadHqpcbx, openHqpcb, loadProject } from "./load";
export type { ProjectTables } from "./load";
