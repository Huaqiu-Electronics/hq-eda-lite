/**
 * lite ORM 对外入口（codec + generated + load + RTree）。
 * generated/ 由数据字典覆盖；业务只经本入口访问表/列元数据与 RTree。
 */
export * from "./codec/plainText";
export * from "./generated";
export { loadHqpcbx, openHqpcb, loadProject } from "./load";
export type { ProjectTables } from "./load";
export {
  OPEN_PROJECT_OK,
  OPEN_PROJECT_FAIL,
  OPEN_PROJECT_DAMAGED,
  DICTIONARY_SCRIPT_NAME,
  inspectHqpcbx,
  readDictionaryScript,
  openHqpcbxText,
  openHqpcbxFile,
  rememberOpenedProject,
  closeOpenedProject,
  openedProject,
} from "./openHqpcbxProject";
export type { OpenedTextProject } from "./openHqpcbxProject";
export {
  CREATE_PROJECT_OK,
  CREATE_PROJECT_FAIL,
  LOAD_PROJECT_OK,
  LOAD_PROJECT_PENDING,
  LOAD_PROJECT_FAIL,
  DEFAULT_PROJECT_NAME,
  DEFAULT_PROJECT_DIR_NAME,
  createHqpcbxProject,
  loadHqpcbxSources,
  defaultProjectDirectory,
} from "./createHqpcbxProject";
export type {
  CreateProjectInput,
  CreatedHqpcbxProject,
  FootprintLibrary,
  ProjectUnit,
} from "./createHqpcbxProject";
export {
  RTreeDAO,
  RTreeError,
  RTreeBulkUpdateStrategy,
  RTREE_DEFAULT_TABLE,
  createRTreeRow,
  chooseBulkUpdateStrategy,
} from "./RTreeJS";
export type {
  RTreeRow,
  RTreePointHit,
  RTreeDynamicSQL,
  RTreeBatchWriteResult,
  RTreeDatabase,
  ObjectNodeRecord,
} from "./RTreeJS";
