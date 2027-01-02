import { ClipperRuntime } from "../geometry/clipperRuntime";
/**
 * HTTP 路由：对齐 Interop/PcbWeb（health/scene/SSE/notify/plugins/host/静态）。
 */
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { URL } from "url";
import { SseHub } from "./sse";
import { HostBridge } from "./hostBridge";
import { diffScene, moveInteriorVia, type CloudScene } from "../scene/patch";
import { SceneCache } from "../scene/cache";
import { loadProject } from "../../orm";
import {
  OPEN_PROJECT_FAIL,
  closeOpenedProject,
  openHqpcbxFile,
  openHqpcbxText,
  rememberOpenedProject,
} from "../../orm/openHqpcbxProject";
import { CREATE_PROJECT_FAIL, LOAD_PROJECT_FAIL, createHqpcbxProject, loadHqpcbxSources } from "../../orm/createHqpcbxProject";
import { readStepFromProject } from "../scene/stepUnwrap";
import { knownPlugins, setPluginContentType } from "./plugins";
import {
  docKindOf,
  resolveSchviewDir,
  validateBoardPath,
  validateOutputPath,
} from "../infra/paths";
import { fulfillHostOp } from "./hostOps";
import { applyTrackWidthRules, readTrackWidthRules } from "../service/trackWidthRules";
import { applySpacingRules, readSpacingRules } from "../service/spacingRules";
import { applyViaRules, readViaRules } from "../service/viaRules";
import { parseCircularPsk } from "../service/viaPadstacks";
import { applyAdditionalRules, readAdditionalRules, type AdditionalRuleSection } from "../service/additionalDesignRules";
import { applyConstraintChanges, readConstraintSnapshot } from "../service/constraintSnapshots";
import { readConstraintParts, readObjectRule, readRuleAreas } from "../service/constraintReadViews";
import { runDrcAll, runDrc } from "../service/drc/DrcRunner";
import { describeDrc } from "../service/drc/drcCatalog";
import { saveRuleJson as previewDrcRuleJson } from "../service/drc/DrcSettingsService";
import * as drcHighlight from "../service/drc/drcHighlight";
import { DrcSettingsService } from "../service/drc/DrcSettingsService";
import { copperCreateOptions, createSolidCopper } from "../service/copper/create";
import { CopperBatch } from "../service/copper/batch";
import { computeCopperLayers } from "../service/copper/layerParallel";
import { VERSION } from "./version";
import { buildOpenApi, sampleBoardPath, sampleSchPath } from "./openapi";
import {
  resolveSwaggerUiDir,
  swaggerHtml,
  contentTypeFor,
  safeJoin,
} from "./swagger";
import { appendTrackAndVias } from "../board/hqpcbxEdit";
import { appendLineFigure, updateLineFigureWidth } from "../board/lineFigures";
import {
  BoardEdit,
  BoardError,
  editBoard,
  isBoardReadonly,
  readonlySaveMessage,
  resolveProjectSavePath,
  saveAsFileName,
  boardError,
  safeRealpath,
  withBoardFileLock,
} from "../board/boardEdit";
import { componentView, viaDrillDiameters, viaView } from "../board/objectViews";
import { editComponentFootprint, readComponentFootprint } from "../board/componentFootprint";
import { editComponent } from "../board/components";
import { prepareComponentPlacement } from "./kicadPlacement";
import { attachStepToComponent, mergeComponentAttrs } from "../board/footprintLibrary";
import {
  getXinlingCategories,
  getXinlingPartDetail,
  searchXinlingParts,
} from "../service/xinlingLibrary";
import { slideTrack } from "../board/slideTrack";
import { listBoardMetadata } from "../board/boardMetadata";
import { queryComponentsSql, queryViasSql, queryBoardMetadataSql, readComponentFootprintSql, queryLineFiguresSql } from "../board/sqliteQueries";
import { stitchVias } from "../board/stitchVias";
import { checkComponentPlacement, checkViaPlacement } from "../board/placementChecks";
import { editDrc, drcDelta, remainingRatlines } from "../service/editFeedback";
import { createViaLayerRadiusLookup, editViaDetailed } from "../board/vias";
import { copperClearance } from "../board/copperClearance";
import { pcbOrderPackage } from "../export/pcbOrder";
import { pickOutputPath, readJSON, writeFileAtomic, writeJSON } from "./io";
import { handleDsn, readSes } from "./specctra";
import { importSes } from "../board/ses";
import { exportGerberZip } from "../export/gerber";
import { exportProjectPng, type PngExportOpts } from "../export/png";
import {
  exportSchPagePng,
  type SchPngExportOpts,
} from "../export/schPng";
import { packSingleHtml } from "../export/singleHtml";
import { SchSceneCache } from "../sch/cache";
import { withSchDocuments, SchDocument } from "../session/schDocument";
import { isHqschPath, loadHqschScene } from "../sch/fromHqsch";
import {
  createEmptyHqsch,
  readonlySchSaveMessage,
  saveAsSchFileName,
  saveHqschFile,
} from "../sch/createHqsch";
import { deleteSchWire, placeSchWire } from "../sch/hqschEdit";
import {
  addSchPage,
  deleteSchPage,
  listSchPages,
  renameSchPage,
} from "../sch/hqschPageEdit";
import {
  deleteSchPart,
  listSchParts,
  moveSchPart,
  placeSchPart,
  rotateSchPart,
} from "../sch/hqschPartEdit";
import {
  createHqschLib,
  createLibPart,
  createLibSymbol,
  listLibEntries,
} from "../sch/hqschLibEdit";
import {
  deleteSchSymbol,
  listSchSymbols,
  moveSchSymbol,
  placeSchSymbol,
  rotateSchSymbol,
} from "../sch/hqschSymbolEdit";
import {
  deleteSchBlock,
  listSchBlocks,
  moveSchBlock,
  placeSchBlock,
} from "../sch/hqschBlockEdit";
import {
  deleteSchGraphics,
  listSchGraphics,
  placeSchGraphic,
  updateSchGraphic,
} from "../sch/hqschGfxEdit";
import {
  addSchPartAttr,
  addSchSymbolAttr,
  deleteSchPartAttr,
  deleteSchSymbolAttr,
  listSchPartAttrs,
  listSchSymbolAttrs,
  updateSchPartAttr,
  updateSchSymbolAttr,
} from "../sch/hqschInstAttrEdit";
import {
  listSchPinsFromScene,
  listSchWiresFromScene,
} from "../sch/schQuery";
import { buildHqpcbNetlist, exportHqpcbNetlist } from "../sch/exportHqpcbNetlist";
import { moveSchPartConnected } from "../sch/schConnectedMove";
import { compareConnectivity } from "../sch/schConnectivity";
import { convertKicadPcbToHqpcbx, convertKicadSchToHqsch, convertKicadSymToHqschLib } from "../kicad";
import { convertAltiumPcbToHqpcbx, convertAltiumSchToHqsch } from "../altium";
import { convertAllegroBrdToHqpcbx } from "../allegro";

/** 默认监听端口（未指定 --listen / :0 时）。 */
const DEFAULT_PORT = 18760;

/**
 * @param {import('http').IncomingMessage} req
 * @returns {boolean}
 */
function isLoopback(req) {
  const ra = String(req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "");
  return (
    ra === "127.0.0.1" ||
    ra === "::1" ||
    ra === "::ffff:127.0.0.1" ||
    ra.endsWith("127.0.0.1")
  );
}

/**
 * @param {string} assetsRoot
 * @param {string} urlPath
 * @returns {string|null}
 */
function safeJoinUnder(assetsRoot, urlPath) {
  const rel = path.posix.normalize("/" + String(urlPath || "")).replace(/^\/+/, "");
  if (!rel || rel === "." || rel.startsWith("..")) return null;
  const full = path.resolve(assetsRoot, ...rel.split("/"));
  const root = path.resolve(assetsRoot);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

class LiteServer {
  assets: string;
  plugins: string;
  port: number;
  version: string;
  sse: SseHub;
  bridge: HostBridge;
  scene: SceneCache;
  schScene: SchSceneCache;
  private schBaselines = new WeakMap<import("../session/hub").SessionRec, {
    token: string;
    board: string;
    netlist: ReturnType<typeof buildHqpcbNetlist>;
  }>();
  schviewRoot: string;
  sessions: import("../session/hub").SessionHub | null;
  httpServer: http.Server | null;
  onShutdown: (() => void) | null;
  swaggerUiDir: string;

  /**
   * @param {{assets:string,plugins:string,port?:number,sessions?:import('../session/hub').SessionHub}} opts
   */
  constructor(opts: {
    assets: string;
    plugins: string;
    port?: number;
    sessions?: import("../session/hub").SessionHub;
  }) {
    this.assets = opts.assets;
    this.plugins = opts.plugins || "";
    this.port = (opts.port || 0) | 0;
    this.version = VERSION;
    this.sse = new SseHub();
    this.bridge = new HostBridge();
    this.scene = new SceneCache();
    this.schScene = new SchSceneCache();
    this.schviewRoot = "";
    try {
      this.schviewRoot = resolveSchviewDir();
    } catch (_) {
      this.schviewRoot = "";
    }
    this.sessions = opts.sessions || null;
    this.httpServer = null;
    this.onShutdown = null;
    this.swaggerUiDir = "";
    try {
      this.swaggerUiDir = resolveSwaggerUiDir();
    } catch (_) {
      this.swaggerUiDir = "";
    }
  }

  handler() {
    const self = this;
    return function (req, res) {
      if (!isLoopback(req)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("forbidden: loopback only");
        return;
      }
      const pathOnly = String((req.url || "/").split("?")[0] || "/");
      // Swagger 页免 COEP，避免 UI 字体/地图等旁路资源被拦；pcbview 仍要 COOP/COEP。
      const isDocs =
        pathOnly === "/swagger" ||
        pathOnly === "/swagger/" ||
        pathOnly.startsWith("/swagger/") ||
        pathOnly === "/openapi.json";
      if (!isDocs) {
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      }
      self.dispatch(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end(String(err && err.message ? err.message : err));
      });
    };
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async dispatch(req, res) {
    return withSchDocuments(file => this.sessions?.schDocument(file), () => this.routeRequest(req, res));
  }

  private async routeRequest(req, res) {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const p = u.pathname;
    if (p.startsWith("/api/pcb/copper/")) {
      try { await ClipperRuntime.load(); }
      catch (error) { writeJSON(res, { ok: false, error: String(error) }, 503); return; }
    }

    if (p === "/sceneSync.js") return this.serveFile(res, path.join(__dirname, "../../web/sceneSync.js"));
    if (p === "/api/health") return this.handleHealth(res);
    if (p === "/api/info") return this.handleInfo(res);
    if (p === "/api/session" || p === "/api/sessions") {
      return this.handleSessionCollection(req, res);
    }
    if (p.startsWith("/api/session/") || p.startsWith("/api/sessions/")) {
      return this.handleSessionItem(req, res, p);
    }
    if (p === "/api/pcb/scene") return this.handleScene(req, res, u);
    if (p === "/api/sch/scene") return this.handleSchScene(req, res, u);
    if (p === "/api/sch/connectivity") return this.handleSchConnectivity(req, res);
    if (p === "/api/sch/pins" || p === "/api/sch/pin") {
      return this.handleSchPins(req, res, u);
    }
    if (
      p === "/api/sch/page/delete" ||
      p === "/api/sch/pages/delete" ||
      p === "/api/sch/delete-page"
    ) {
      return this.handleSchPageDelete(req, res, u);
    }
    if (p === "/api/sch/pages" || p === "/api/sch/page") {
      if (req.method === "DELETE") return this.handleSchPageDelete(req, res, u);
      return this.handleSchPages(req, res, u);
    }
    if (
      p === "/api/sch/page/rename" ||
      p === "/api/sch/pages/rename" ||
      p === "/api/sch/rename-page"
    ) {
      return this.handleSchPageRename(req, res, u);
    }
    if (
      p === "/api/sch/wire/delete" ||
      p === "/api/sch/wires/delete" ||
      p === "/api/sch/delete-wire"
    ) {
      return this.handleSchWireDelete(req, res, u);
    }
    if (p === "/api/sch/wire" || p === "/api/sch/wires") {
      if (req.method === "GET") return this.handleSchWiresQuery(req, res, u);
      if (req.method === "DELETE") return this.handleSchWireDelete(req, res, u);
      return this.handleSchWire(req, res, u);
    }
    if (
      p === "/api/sch/part/attr/update" ||
      p === "/api/sch/parts/attr/update"
    ) {
      return this.handleSchPartAttrUpdate(req, res, u);
    }
    if (
      p === "/api/sch/part/attr/delete" ||
      p === "/api/sch/parts/attr/delete"
    ) {
      return this.handleSchPartAttrDelete(req, res, u);
    }
    if (p === "/api/sch/part/attr" || p === "/api/sch/parts/attr") {
      if (req.method === "POST") return this.handleSchPartAttrAdd(req, res, u);
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    if (p === "/api/sch/part/attrs" || p === "/api/sch/parts/attrs") {
      return this.handleSchPartAttrsQuery(req, res, u);
    }
    if (
      p === "/api/sch/symbol/attr/update" ||
      p === "/api/sch/symbols/attr/update"
    ) {
      return this.handleSchSymbolAttrUpdate(req, res, u);
    }
    if (
      p === "/api/sch/symbol/attr/delete" ||
      p === "/api/sch/symbols/attr/delete"
    ) {
      return this.handleSchSymbolAttrDelete(req, res, u);
    }
    if (p === "/api/sch/symbol/attr" || p === "/api/sch/symbols/attr") {
      if (req.method === "POST") return this.handleSchSymbolAttrAdd(req, res, u);
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    if (p === "/api/sch/symbol/attrs" || p === "/api/sch/symbols/attrs") {
      return this.handleSchSymbolAttrsQuery(req, res, u);
    }
    if (
      p === "/api/sch/part/rotate" ||
      p === "/api/sch/parts/rotate"
    ) {
      return this.handleSchPartRotate(req, res, u);
    }
    if (p === "/api/sch/part/move" || p === "/api/sch/parts/move") {
      return this.handleSchPartMove(req, res, u);
    }
    if (
      p === "/api/sch/part/delete" ||
      p === "/api/sch/parts/delete" ||
      p === "/api/sch/delete-part"
    ) {
      return this.handleSchPartDelete(req, res, u);
    }
    if (p === "/api/sch/part" || p === "/api/sch/parts") {
      if (req.method === "GET") return this.handleSchPartsQuery(req, res, u);
      if (req.method === "DELETE") return this.handleSchPartDelete(req, res, u);
      return this.handleSchPartPlace(req, res, u);
    }
    if (
      p === "/api/sch/symbol/rotate" ||
      p === "/api/sch/symbols/rotate"
    ) {
      return this.handleSchSymbolRotate(req, res, u);
    }
    if (p === "/api/sch/symbol/move" || p === "/api/sch/symbols/move") {
      return this.handleSchSymbolMove(req, res, u);
    }
    if (
      p === "/api/sch/symbol/delete" ||
      p === "/api/sch/symbols/delete" ||
      p === "/api/sch/delete-symbol"
    ) {
      return this.handleSchSymbolDelete(req, res, u);
    }
    if (p === "/api/sch/symbol" || p === "/api/sch/symbols") {
      if (req.method === "GET") return this.handleSchSymbolsQuery(req, res, u);
      if (req.method === "DELETE") return this.handleSchSymbolDelete(req, res, u);
      return this.handleSchSymbolPlace(req, res, u);
    }
    if (
      p === "/api/sch/graphic/update" ||
      p === "/api/sch/graphics/update"
    ) {
      return this.handleSchGraphicUpdate(req, res, u);
    }
    if (
      p === "/api/sch/graphic/delete" ||
      p === "/api/sch/graphics/delete" ||
      p === "/api/sch/delete-graphic"
    ) {
      return this.handleSchGraphicDelete(req, res, u);
    }
    if (p === "/api/sch/graphic" || p === "/api/sch/graphics") {
      if (req.method === "GET") return this.handleSchGraphicsQuery(req, res, u);
      if (req.method === "DELETE") return this.handleSchGraphicDelete(req, res, u);
      if (req.method === "PATCH" || req.method === "PUT") {
        return this.handleSchGraphicUpdate(req, res, u);
      }
      return this.handleSchGraphicPlace(req, res, u);
    }
    if (p === "/api/sch/block/move" || p === "/api/sch/blocks/move") {
      return this.handleSchBlockMove(req, res, u);
    }
    if (
      p === "/api/sch/block/delete" ||
      p === "/api/sch/blocks/delete" ||
      p === "/api/sch/delete-block"
    ) {
      return this.handleSchBlockDelete(req, res, u);
    }
    if (p === "/api/sch/block" || p === "/api/sch/blocks") {
      if (req.method === "GET") return this.handleSchBlocksQuery(req, res, u);
      if (req.method === "DELETE") return this.handleSchBlockDelete(req, res, u);
      return this.handleSchBlockPlace(req, res, u);
    }
    if (
      p === "/api/sch/lib/new" ||
      p === "/api/sch/library/new" ||
      p === "/api/sch/create-lib"
    ) {
      return this.handleSchLibCreate(req, res, u);
    }
    if (
      p === "/api/sch/lib/part" ||
      p === "/api/sch/lib/package" ||
      p === "/api/sch/part/new" ||
      p === "/api/sch/create-part"
    ) {
      return this.handleSchLibPartCreate(req, res, u);
    }
    if (
      p === "/api/sch/lib/symbol" ||
      p === "/api/sch/symbol/new" ||
      p === "/api/sch/create-symbol"
    ) {
      return this.handleSchLibSymbolCreate(req, res, u);
    }
    if (p === "/api/sch/lib" || p === "/api/sch/library") {
      if (req.method === "GET") return this.handleSchLibList(req, res, u);
      if (req.method === "POST") return this.handleSchLibCreate(req, res, u);
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/POST only");
      return;
    }
    if (
      p === "/api/sch/netlist" ||
      p === "/api/sch/export/netlist" ||
      p === "/api/sch/export/hqpcb"
    ) {
      return this.handleSchNetlist(req, res, u);
    }
    if (p === "/api/pcb/step") return this.handleStep(req, res, u);
    if (p === "/api/pcb/components/footprint") return this.handleComponentFootprint(req, res, u);
    if (p === "/api/pcb/components" || p === "/api/pcb/component") return this.handleComponents(req, res, u, p === "/api/pcb/component");
    if (p === "/api/pcb/metadata") return this.handleMetadata(req, res, u);
    if (p === "/api/pcb/vias/stitch") return this.handleViaStitch(req, res, u);
    if (p === "/api/pcb/via" || p === "/api/pcb/vias") return this.handleVias(req, res, u);
    if (p === "/api/pcb/line") return this.handlePcbLine(req, res, u);
    if (p === "/api/pcb/track/slide") return this.handleTrackSlide(req, res, u);
    if (p === "/api/pcb/track" || p === "/api/pcb/tracks") {
      return this.handlePcbTrack(req, res, u);
    }
    if (p === "/api/pcb/open") return this.handlePcbOpen(req, res);
    if (p === "/api/pcb/create") return this.handlePcbCreate(req, res);
    if (p === "/api/pcb/library/categories") return this.handleLibraryCategories(req, res);
    if (p === "/api/pcb/library/search") return this.handleLibrarySearch(req, res, u);
    if (p === "/api/pcb/library/detail") return this.handleLibraryDetail(req, res, u);
    if (p === "/api/pcb/load") return this.handlePcbLoad(req, res);
    if (p === "/api/pcb/import/kicad" || p === "/api/session/import/kicad") {
      return this.handleKicadImport(req, res);
    }
    if (p === "/api/pcb/import/altium" || p === "/api/session/import/altium") {
      return this.handleAltiumImport(req, res);
    }
    if (p === "/api/pcb/import/allegro" || p === "/api/session/import/allegro") {
      return this.handleAllegroImport(req, res);
    }
    if (p === "/api/sch/import/kicad") {
      return this.handleKicadSchImport(req, res);
    }
    if (p === "/api/sch/lib/import/kicad") {
      return this.handleKicadSymImport(req, res);
    }
    if (p === "/api/sch/import/altium") {
      return this.handleAltiumSchImport(req, res);
    }
    if (p === "/api/sch/new" || p === "/api/sch/create") {
      return this.handleSchNew(req, res);
    }
    if (p === "/api/sch/save") return this.handleSchSave(req, res, u);
    if (p === "/api/pcb/save") return this.handlePcbSave(req, res, u);
    if (p === "/api/pcb/copper/repour") return this.handleCopperRepour(req, res, u);
    if (p === "/api/pcb/copper/create") return this.handleCopperCreate(req, res, u);
    if (p === "/api/pcb/rules/width") return this.handleDesignRules(req, res, u, "width");
    if (p === "/api/pcb/rules/diff") return this.handleDesignRules(req, res, u, "diff");
    if (p === "/api/pcb/rules/spacing") return this.handleDesignRules(req, res, u, "spacing");
    if (p === "/api/pcb/rules/via") return this.handleDesignRules(req, res, u, "via");
    if (p === "/api/pcb/rules/via/psk") return this.handleViaPsk(req, res, u);
    if (p === "/api/pcb/rules/board") return this.handleDesignRules(req, res, u, "board");
    if (p === "/api/pcb/rules/component") return this.handleDesignRules(req, res, u, "component");
    if (p === "/api/pcb/rules/smd") return this.handleDesignRules(req, res, u, "smd");
    if (p === "/api/pcb/rules/length") return this.handleDesignRules(req, res, u, "length");
    if (p === "/api/pcb/constraints") return this.handleConstraintSnapshot(req, res, u);
    if (p === "/api/pcb/rules/object") return this.handleObjectRule(req, res, u);
    if (p === "/api/pcb/drc/run") return void this.handleDrcRun(req, res, u);
    if (p === "/api/pcb/drc/highlight") return void this.handleDrcHighlight(req, res, u);
    if (p === "/api/pcb/drc/settings") return void this.handleDrcSettings(req, res, u);
    if (p === "/api/pcb/dsn" || p === "/api/pcb/export/dsn") return handleDsn(this, req, res, u);
    if (p === "/api/pcb/import/ses") {
      if (req.method !== "POST") return writeJSON(res, { ok: false, error: "POST only" }, 405);
      try {
        const { body, rec } = await this.readEditableBodyAndSession(req, u);
        const routes = readSes(body);
        const result = await this.applyBoardEdit(rec, "ses.import", board => importSes(board, routes));
        writeJSON(res, { ok: true, session: rec.id, board: rec.board, ...result });
      } catch (error) {
        this.writeBoardError(res, error);
      }
      return;
    }
    if (p === "/api/pcb/gerber") return this.handlePcbGerber(req, res, u);
    if (p === "/api/pcb/png") return this.handlePcbPng(req, res, u);
    if (p === "/api/sch/png" || p === "/api/sch/export/png") {
      return this.handleSchPng(req, res, u);
    }
    if (p === "/api/pcb/html" || p === "/api/sch/html" || p === "/api/export/html") {
      return this.handleExportHtml(req, res, u, p);
    }
    if (p === "/api/pcb/events" || p === "/api/sch/events") {
      return this.handleEvents(req, res, u);
    }
    if (p === "/api/pcb/notify" || p === "/api/sch/notify") {
      return this.handleNotify(req, res, u);
    }
    if (p === "/api/pcb/shutdown") return this.handleShutdown(req, res);
    if (p === "/api/plugins") return this.handlePluginsList(req, res);
    if (p.startsWith("/api/plugins/")) return this.handlePluginFile(req, res, p);
    if (p === "/api/plugin/host") return this.handlePluginHost(req, res);
    if (p === "/api/plugin/host/pull") return this.handlePluginHostPull(req, res, u);
    if (p === "/api/plugin/host/reply") return this.handlePluginHostReply(req, res);
    if (p === "/openapi.json") return this.handleOpenApi(res);
    if (p === "/swagger" || p === "/swagger/") return this.handleSwaggerIndex(res);
    if (p.startsWith("/swagger/ui/")) return this.handleSwaggerAsset(res, p);
    if (p === "/schview" || p === "/schview/") {
      if (!this.schviewRoot) {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("schview missing; ensure lite/schview exists");
        return;
      }
      return this.serveFile(res, path.join(this.schviewRoot, "index.html"));
    }
    if (p.startsWith("/schview/")) {
      return this.handleSchviewStatic(req, res, p);
    }
    if (p === "/pcbview" || p === "/") return this.serveFile(res, path.join(this.assets, "index.html"));
    return this.handleStatic(req, res, p);
  }

  handleOpenApi(res) {
    const doc = buildOpenApi({
      version: this.version,
      sessionMode: this.sessions ? this.sessions.mode : "",
    });
    writeJSON(res, doc);
  }

  handleSwaggerIndex(res) {
    if (!this.swaggerUiDir) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("swagger-ui-dist missing; run npm install in lite/");
      return;
    }
    const body = swaggerHtml();
    const buf = Buffer.from(body, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": buf.length,
      "Cache-Control": "no-store",
    });
    res.end(buf);
  }

  /**
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handleSwaggerAsset(res, pathname) {
    if (!this.swaggerUiDir) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("swagger-ui-dist missing");
      return;
    }
    const rel = pathname.slice("/swagger/ui/".length);
    const full = safeJoin(this.swaggerUiDir, rel);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const data = fs.readFileSync(full);
    res.writeHead(200, {
      "Content-Type": contentTypeFor(full),
      "Content-Length": data.length,
      "Cache-Control": "public, max-age=86400",
    });
    res.end(data);
  }

  handleHealth(res) {
    writeJSON(res, {
      ok: true,
      port: this.port,
      version: this.version,
      pid: process.pid,
      host: "hqpcb-lite",
      sessionMode: this.sessions ? this.sessions.mode : "",
      sessions: this.sessions ? this.sessions.map.size : 0,
    });
  }

  handleInfo(res) {
    writeJSON(res, {
      ok: true,
      port: this.port,
      version: this.version,
      assets: this.assets,
      plugins: this.plugins,
      pid: process.pid,
      standalone: true,
      sampleBoard: sampleBoardPath(),
      sampleSch: sampleSchPath(),
      host: "hqpcb-lite",
      sessionMode: this.sessions ? this.sessions.mode : "",
      sessions: this.sessions ? this.sessions.list() : [],
    });
  }

  /**
   * REST：POST 申请会话；GET 列举。
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */

  /**
   * POST /api/pcb/create — 新建 .hqpcbx：写到指定目录，按字典脚本建表并建立 RTree。
   * 会话的板路径就是该文件，保存时写回同一文件。
   */
  async handlePcbCreate(req, res) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, message: CREATE_PROJECT_FAIL }, 405);
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = (await readJSON(req)) as Record<string, unknown>;
    } catch {
      writeJSON(res, { ok: false, message: CREATE_PROJECT_FAIL }, 400);
      return;
    }
    const created = createHqpcbxProject(body);
    if (!created.ok || !created.path || !created.opened?.database) {
      writeJSON(res, { ok: false, message: created.message, detail: created.detail || "" }, 400);
      return;
    }
    let session = null;
    if (this.sessions) {
      try {
        const requestedId = body.id ?? body.sessionId;
        session = this.sessions.create(created.path, {
          readonly: this.wantsReadonly(body.readonly),
          id: typeof requestedId === "string" ? requestedId : undefined,
        });
      } catch (error) {
        closeOpenedProject(created.path);
        try { fs.unlinkSync(created.path); } catch { /* created file */ }
        writeJSON(res, {
          ok: false,
          message: CREATE_PROJECT_FAIL,
          detail: error instanceof Error ? error.message : String(error),
        }, 400);
        return;
      }
    }
    writeJSON(res, {
      ok: true,
      message: created.message,
      path: created.path,
      name: created.name,
      directory: created.directory,
      readonly: session ? session.readonly === true : false,
      layerCount: created.layerCount,
      unit: created.unit,
      stackComponents: created.stackComponents,
      componentCount: created.componentCount,
      netCount: created.netCount,
      libraryCount: created.libraryCount,
      footprintCount: created.footprintCount,
      netlistPath: created.netlistPath,
      netlistLoaded: created.netlistLoaded,
      libraries: created.libraries,
      dictVersion: created.opened.dictVersion,
      tableCount: created.opened.tableCount,
      rowCount: created.opened.rowCount,
      rtreeCount: created.opened.rtreeCount,
      session,
    });
  }

  /**
   * POST /api/pcb/load — 按已记录或本次提交的路径加载网表和封装。
   * 路径不存在时只更新记录。结果写回同一工程文件并重建 RTree。
   */
  async handlePcbLoad(req, res) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, message: LOAD_PROJECT_FAIL }, 405);
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = (await readJSON(req)) as Record<string, unknown>;
    } catch {
      writeJSON(res, { ok: false, message: LOAD_PROJECT_FAIL }, 400);
      return;
    }
    let file = String(body.path || body.board || "").trim();
    try {
      const sid = String(body.session || body.sessionId || "").trim();
      if (sid) file = this.requireEditableSession(sid).board;
    } catch (error) {
      writeJSON(res, {
        ok: false,
        message: LOAD_PROJECT_FAIL,
        detail: error instanceof Error ? error.message : String(error),
      }, 400);
      return;
    }
    if (!file) {
      writeJSON(res, { ok: false, message: LOAD_PROJECT_FAIL, detail: "session or path is required" }, 400);
      return;
    }
    const loaded = loadHqpcbxSources(file, body, (edit) => {
      const documents = this.sessions?.documents;
      if (documents?.get(file)) {
        documents.edit(file, edit);
        documents.save(file, file);
      } else {
        editBoard(file, edit);
      }
    });
    if (!loaded.ok) {
      writeJSON(res, { ok: false, message: loaded.message, detail: loaded.detail || "" }, 400);
      return;
    }
    writeJSON(res, {
      ok: true,
      message: loaded.message,
      path: loaded.path,
      netlistPath: loaded.netlistPath,
      netlistLoaded: loaded.netlistLoaded,
      componentCount: loaded.componentCount,
      netCount: loaded.netCount,
      footprintCount: loaded.footprintCount,
      libraryCount: loaded.libraryCount,
      libraries: loaded.libraries,
      rtreeCount: loaded.opened?.rtreeCount,
    });
  }

  /**
   * POST /api/pcb/open — 打开 .hqpcbx 文本工程：完整性、字典版本建表、导入、RTree。
   * body: { path|board } 或 { name, text }。
   */
  async handlePcbOpen(req, res) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, message: OPEN_PROJECT_FAIL }, 405);
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = (await readJSON(req)) as Record<string, unknown>;
    } catch {
      writeJSON(res, { ok: false, message: OPEN_PROJECT_FAIL }, 400);
      return;
    }
    const rawPath = String(body.path || body.board || "").trim();
    let filePath = "";
    let createdTemp = false;
    try {
      let opened;
      if (rawPath) {
        filePath = path.resolve(rawPath);
        if (path.extname(filePath).toLowerCase() !== ".hqpcbx" || !fs.existsSync(filePath)) {
          writeJSON(res, { ok: false, message: OPEN_PROJECT_FAIL });
          return;
        }
        opened = openHqpcbxFile(filePath);
      } else if (typeof body.text === "string") {
        opened = openHqpcbxText(body.text);
        if (opened.ok && opened.database) {
          let base = path.basename(String(body.name || "project.hqpcbx"));
          base = base.replace(/[^\w.\-]+/g, "_");
          if (!base.toLowerCase().endsWith(".hqpcbx")) base += ".hqpcbx";
          const dir = path.join(os.tmpdir(), "hqpcb-lite", "open");
          fs.mkdirSync(dir, { recursive: true });
          // 每次打开单独落盘。中文文件名会被收成同一串下划线，不能互相覆盖。
          filePath = path.join(dir, crypto.randomBytes(6).toString("hex") + "-" + base);
          fs.writeFileSync(filePath, body.text, "utf8");
          createdTemp = true;
          rememberOpenedProject(filePath, opened.database);
        }
      } else {
        writeJSON(res, { ok: false, message: OPEN_PROJECT_FAIL });
        return;
      }
      if (!opened.ok || !opened.database || !filePath) {
        writeJSON(res, { ok: false, message: opened.message, detail: opened.detail || "" });
        return;
      }
      let session = null;
      if (this.sessions) {
        try {
          const requestedId = body.id ?? body.sessionId;
          const pub = this.sessions.create(filePath, {
            readonly: this.wantsReadonly(body.readonly),
            id: typeof requestedId === "string" ? requestedId : undefined,
          });
          session = {
            ...pub,
            viewUrl: pub.viewUrl + "&openNotice=" + encodeURIComponent(opened.message),
          };
        } catch (error) {
          closeOpenedProject(filePath);
          if (createdTemp) {
            try { fs.unlinkSync(filePath); } catch { /* temp copy */ }
          }
          writeJSON(res, {
            ok: false,
            message: OPEN_PROJECT_FAIL,
            detail: error instanceof Error ? error.message : String(error),
          });
          return;
        }
      }
      writeJSON(res, {
        ok: true,
        message: opened.message,
        readonly: session ? session.readonly === true : false,
        session,
        dictVersion: opened.dictVersion,
        tableCount: opened.tableCount,
        rowCount: opened.rowCount,
        rtreeCount: opened.rtreeCount,
      });
    } catch (error) {
      if (filePath) closeOpenedProject(filePath);
      writeJSON(res, {
        ok: false,
        message: OPEN_PROJECT_FAIL,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * POST /api/pcb/import/altium — 独立读取二进制 `.PcbDoc`（OLE/CFB），写出 `.hqpcbx`，创建会话。
   * body: { pcbdoc|pcb|altium|source, hqpcbx|board|path|output, overwrite?, readonly?, id|sessionId? }
   * 不调用 V5 CLI。
   */
  async handleAltiumImport(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      const pcb = String(
        body.pcbdoc || body.pcb || body.altium || body.source || "",
      ).trim();
      const hqpcbx = String(
        body.hqpcbx || body.board || body.path || body.output || "",
      ).trim();
      if (!pcb) throw new Error("missing pcbdoc / pcb / altium path");
      if (!hqpcbx) throw new Error("missing hqpcbx / board path");
      const pcbAbs = path.resolve(pcb);
      const hqpcbxAbs = path.resolve(hqpcbx);
      if (path.extname(pcbAbs).toLowerCase() !== ".pcbdoc") {
        throw new Error("pcb path must end with .PcbDoc");
      }
      if (path.extname(hqpcbxAbs).toLowerCase() !== ".hqpcbx") {
        throw new Error("hqpcbx path must end with .hqpcbx");
      }
      const stats = convertAltiumPcbToHqpcbx({
        pcbPath: pcbAbs,
        hqpcbxPath: hqpcbxAbs,
        overwrite: body.overwrite !== false,
      });
      const pub = this.sessions.create(hqpcbxAbs, {
        readonly: body.readonly,
        id: body.id || body.sessionId,
      });
      writeJSON(res, { ok: true, session: pub, stats }, 201);
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && e.message ? e.message : e) },
        400,
      );
    }
  }

  /**
   * POST /api/pcb/import/allegro — 独立读取 Allegro `.brd`（Native16），写出 `.hqpcbx`，创建会话。
   * body: { brd|allegro|source|pcb, hqpcbx|board|path|output, overwrite?, readonly?, id|sessionId? }
   * 不调用 HQPCB_CLI。
   */
  async handleAllegroImport(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      const brd = String(body.brd || body.allegro || body.source || body.pcb || "").trim();
      const hqpcbx = String(body.hqpcbx || body.board || body.path || body.output || "").trim();
      if (!brd) throw new Error("missing brd / allegro path");
      if (!hqpcbx) throw new Error("missing hqpcbx / board path");
      const brdAbs = path.resolve(brd);
      const hqpcbxAbs = path.resolve(hqpcbx);
      if (path.extname(brdAbs).toLowerCase() !== ".brd") {
        throw new Error("brd path must end with .brd");
      }
      if (path.extname(hqpcbxAbs).toLowerCase() !== ".hqpcbx") {
        throw new Error("hqpcbx path must end with .hqpcbx");
      }
      const stats = convertAllegroBrdToHqpcbx({
        brdPath: brdAbs,
        hqpcbxPath: hqpcbxAbs,
        overwrite: body.overwrite !== false,
      });
      const pub = this.sessions.create(hqpcbxAbs, {
        readonly: body.readonly,
        id: body.id || body.sessionId,
      });
      writeJSON(res, { ok: true, session: pub, stats }, 201);
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && e.message ? e.message : e) },
        400,
      );
    }
  }

  /**
   * POST /api/pcb/import/kicad — 独立读取 .kicad_pcb（+可选 .kicad_pro），写出 .hqpcbx，创建会话并保持打开。
   * body: { kicad|kicad_pcb|source, hqpcbx|board|path|output, overwrite?, readonly?, id|sessionId? }
   */
  async handleKicadImport(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      const kicad = String(
        body.kicad || body.kicad_pcb || body.source || "",
      ).trim();
      const hqpcbx = String(
        body.hqpcbx || body.board || body.path || body.output || "",
      ).trim();
      if (!kicad) throw new Error("missing kicad / kicad_pcb path");
      if (!hqpcbx) throw new Error("missing hqpcbx / board path");
      const kicadAbs = path.resolve(kicad);
      const hqpcbxAbs = path.resolve(hqpcbx);
      if (path.extname(kicadAbs).toLowerCase() !== ".kicad_pcb") {
        throw new Error("kicad path must end with .kicad_pcb");
      }
      if (path.extname(hqpcbxAbs).toLowerCase() !== ".hqpcbx") {
        throw new Error("hqpcbx path must end with .hqpcbx");
      }
      const stats = convertKicadPcbToHqpcbx({
        kicadPath: kicadAbs,
        hqpcbxPath: hqpcbxAbs,
        overwrite: body.overwrite !== false,
      });
      const pub = this.sessions.create(hqpcbxAbs, {
        readonly: body.readonly,
        id: body.id || body.sessionId,
      });
      writeJSON(res, { ok: true, session: pub, stats }, 201);
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && e.message ? e.message : e) },
        400,
      );
    }
  }

  /**
   * POST /api/sch/new（别名 /api/sch/create）— 新建空白 .HQSch 并返回会话。
   * 对齐 yuanlitu NewDesign：SCHEMATIC1 / PAGE1，空 cache。
   * body: { path|hqsch|board|output, overwrite?, readonly?, id|sessionId?, schematic?, page?, paper? }
   * path 可省略：落到临时目录（name 默认 untitled.HQSch）。
   */
  async handleSchNew(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = (await readJSON(req)) as Record<string, unknown>;
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      let hqsch = String(
        body.path || body.hqsch || body.board || body.output || ""
      ).trim();
      if (!hqsch) {
        let base = path.basename(String(body.name || "untitled.HQSch"));
        base = base.replace(/[^\w.\-]+/g, "_");
        if (!base.toLowerCase().endsWith(".hqsch")) base += ".HQSch";
        const dir = path.join(os.tmpdir(), "hqpcb-lite", "sch-new");
        fs.mkdirSync(dir, { recursive: true });
        hqsch = path.join(dir, crypto.randomBytes(6).toString("hex") + "-" + base);
      }
      const hqschAbs = path.resolve(hqsch);
      if (path.extname(hqschAbs).toLowerCase() !== ".hqsch") {
        throw new Error("hqsch path must end with .hqsch / .HQSch");
      }
      const created = createEmptyHqsch({
        hqsch: hqschAbs,
        overwrite: body.overwrite === true,
        schematic: typeof body.schematic === "string" ? body.schematic : undefined,
        page: typeof body.page === "string" ? body.page : undefined,
        paper: typeof body.paper === "string" ? body.paper : undefined,
      });
      const pub = this.sessions.create(created.hqsch, {
        readonly: body.readonly === true,
        id:
          typeof body.id === "string"
            ? body.id
            : typeof body.sessionId === "string"
              ? body.sessionId
              : undefined,
      });
      writeJSON(
        res,
        {
          ok: true,
          hqsch: created.hqsch,
          schematic: created.schematic,
          page: created.page,
          paper: created.paper,
          bytes: created.bytes,
          session: pub,
        },
        201
      );
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && (e as Error).message ? (e as Error).message : e) },
        400
      );
    }
  }

  /**
   * POST /api/sch/import/kicad — 读取 .kicad_sch（含层次子页），写出 .hqsch。
   * body: { kicad|kicad_sch|source, hqsch|output|path, overwrite? }
   */
  async handleKicadSchImport(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      const kicad = String(body.kicad || body.kicad_sch || body.source || "").trim();
      const hqsch = String(body.hqsch || body.output || body.path || "").trim();
      if (!kicad) throw new Error("missing kicad / kicad_sch path");
      if (!hqsch) throw new Error("missing hqsch / output path");
      const kicadAbs = path.resolve(kicad);
      const hqschAbs = path.resolve(hqsch);
      if (path.extname(kicadAbs).toLowerCase() !== ".kicad_sch") {
        throw new Error("kicad path must end with .kicad_sch");
      }
      if (path.extname(hqschAbs).toLowerCase() !== ".hqsch") {
        throw new Error("hqsch path must end with .hqsch");
      }
      const stats = convertKicadSchToHqsch({
        kicadSch: kicadAbs,
        hqsch: hqschAbs,
        overwrite: body.overwrite !== false,
      });
      writeJSON(res, { ok: true, hqsch: hqschAbs, stats }, 201);
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && e.message ? e.message : e) },
        400,
      );
    }
  }

  /**
   * POST /api/sch/import/altium — 读取 Altium `.SchDoc`（二进制 OLE / ASCII，含层次子页与
   * `Managed/Sheets/<GUID>/`）或 `.PrjPcb` 工程，写出 `.hqsch`，默认创建 schview 会话。
   * body: { schdoc|prjpcb|altium|source, hqsch|output|path, overwrite?, session?, readonly?, id|sessionId? }
   * session=false 时只转换不建会话。
   */
  async handleAltiumSchImport(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      const src = String(
        body.schdoc || body.prjpcb || body.altium || body.source || "",
      ).trim();
      const hqsch = String(body.hqsch || body.output || body.path || "").trim();
      if (!src) throw new Error("missing schdoc / prjpcb / altium path");
      if (!hqsch) throw new Error("missing hqsch / output path");
      const hqschAbs = path.resolve(hqsch);
      const id = String(body.id || body.sessionId || "").trim();
      const sessions = body.session === false ? null : this.sessions;
      if (id && sessions?.mode === "multi" && sessions.get(id)) {
        throw new Error("session id already exists: " + id);
      }
      const stats = convertAltiumSchToHqsch({
        schDoc: src,
        hqsch: hqschAbs,
        overwrite: body.overwrite !== false,
      });
      const pub = sessions?.create(hqschAbs, { readonly: body.readonly, id });
      const existing = this.sessions?.list().find((s) =>
        s.id !== pub?.id && safeRealpath(s.board) === safeRealpath(hqschAbs)
      );
      if (existing) {
        const rec = this.sessions?.get(existing.id);
        if (rec) rec.sch = new SchDocument(hqschAbs);
        this.afterSchEdit(existing.id, "sch.import.altium");
      }
      writeJSON(
        res,
        { ok: true, hqsch: hqschAbs, stats, ...(pub ? { session: pub } : {}) },
        201,
      );
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && e.message ? e.message : e) },
        400,
      );
    }
  }

  /**
   * POST /api/sch/lib/import/kicad — 读取 .kicad_sym，写出 .HQSchLib。
   * body: { kicad|kicad_sym|source, hqschlib|output|path, overwrite? }
   */
  async handleKicadSymImport(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    try {
      const kicad = String(body.kicad || body.kicad_sym || body.source || "").trim();
      const hqschlib = String(body.hqschlib || body.output || body.path || "").trim();
      if (!kicad) throw new Error("missing kicad / kicad_sym path");
      if (!hqschlib) throw new Error("missing hqschlib / output path");
      const kicadAbs = path.resolve(kicad);
      const libAbs = path.resolve(hqschlib);
      if (path.extname(kicadAbs).toLowerCase() !== ".kicad_sym") {
        throw new Error("kicad path must end with .kicad_sym");
      }
      if (path.extname(libAbs).toLowerCase() !== ".hqschlib") {
        throw new Error("hqschlib path must end with .HQSchLib");
      }
      const stats = convertKicadSymToHqschLib({
        kicadSym: kicadAbs,
        hqschlib: libAbs,
        overwrite: body.overwrite !== false,
      });
      writeJSON(res, { ok: true, hqschlib: libAbs, stats }, 201);
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && e.message ? e.message : e) },
        400,
      );
    }
  }

  async handleSessionCollection(req, res) {
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    if (req.method === "GET") {
      writeJSON(res, {
        ok: true,
        mode: this.sessions.mode,
        sessions: this.sessions.list(),
      });
      return;
    }
    if (req.method === "POST") {
      let body;
      try {
        body = await readJSON(req);
      } catch (_) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad json");
        return;
      }
      try {
        const pub = this.sessions.create(body.board || body.path || "", {
          readonly: body.readonly,
          id: body.id || body.sessionId,
        });
        writeJSON(res, { ok: true, session: pub }, 201);
      } catch (e) {
        writeJSON(
          res,
          { ok: false, error: String(e && e.message ? e.message : e) },
          400
        );
      }
      return;
    }
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("GET/POST only");
  }

  /**
   * REST：GET/DELETE /api/session/:id ；POST …/tracks|save
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  async handleSessionItem(req, res, pathname) {
    if (!this.sessions) {
      writeJSON(res, { ok: false, error: "sessions disabled" }, 503);
      return;
    }
    const rest = pathname.replace(/^\/api\/sessions?\//, "").replace(/\/$/, "");
    let parts = rest.split("/").filter(Boolean);
    const id = decodeURIComponent(parts[0] || "");
    let action = (parts[1] || "").toLowerCase();
    // 原理图会话路径：/api/session/:id/sch/part|symbol|block|…
    if (action === "sch") {
      parts = [parts[0], ...parts.slice(2)];
      action = (parts[1] || "").toLowerCase();
    }
    if (!id) {
      writeJSON(res, { ok: false, error: "empty session id" }, 400);
      return;
    }
    if (action === "tracks" || action === "track") {
      return this.handlePcbTrack(req, res, null, id);
    }
    if (action === "pins" || action === "pin") {
      return this.handleSchPins(req, res, null, id);
    }
    if (action === "pages" || action === "page") {
      const sub = (parts[2] || "").toLowerCase();
      if (sub === "rename") return this.handleSchPageRename(req, res, null, id);
      if (sub === "delete" || req.method === "DELETE") {
        return this.handleSchPageDelete(req, res, null, id);
      }
      return this.handleSchPages(req, res, null, id);
    }
    if (action === "wires" || action === "wire") {
      const sub = (parts[2] || "").toLowerCase();
      if (sub === "delete" || req.method === "DELETE") {
        return this.handleSchWireDelete(req, res, null, id);
      }
      if (req.method === "GET") return this.handleSchWiresQuery(req, res, null, id);
      return this.handleSchWire(req, res, null, id);
    }
    if (action === "parts" || action === "part") {
      const sub = (parts[2] || "").toLowerCase();
      if (sub === "attrs" && req.method === "GET") {
        return this.handleSchPartAttrsQuery(req, res, null, id);
      }
      if (sub === "attr") {
        const sub2 = (parts[3] || "").toLowerCase();
        if (sub2 === "update") return this.handleSchPartAttrUpdate(req, res, null, id);
        if (sub2 === "delete") return this.handleSchPartAttrDelete(req, res, null, id);
        if (req.method === "POST") return this.handleSchPartAttrAdd(req, res, null, id);
      }
      if (sub === "move") return this.handleSchPartMove(req, res, null, id);
      if (sub === "rotate") return this.handleSchPartRotate(req, res, null, id);
      if (sub === "delete" || req.method === "DELETE") {
        return this.handleSchPartDelete(req, res, null, id);
      }
      if (req.method === "GET") return this.handleSchPartsQuery(req, res, null, id);
      return this.handleSchPartPlace(req, res, null, id);
    }
    if (action === "symbols" || action === "symbol") {
      const sub = (parts[2] || "").toLowerCase();
      if (sub === "attrs" && req.method === "GET") {
        return this.handleSchSymbolAttrsQuery(req, res, null, id);
      }
      if (sub === "attr") {
        const sub2 = (parts[3] || "").toLowerCase();
        if (sub2 === "update") return this.handleSchSymbolAttrUpdate(req, res, null, id);
        if (sub2 === "delete") return this.handleSchSymbolAttrDelete(req, res, null, id);
        if (req.method === "POST") return this.handleSchSymbolAttrAdd(req, res, null, id);
      }
      if (sub === "move") return this.handleSchSymbolMove(req, res, null, id);
      if (sub === "rotate") return this.handleSchSymbolRotate(req, res, null, id);
      if (sub === "delete" || req.method === "DELETE") {
        return this.handleSchSymbolDelete(req, res, null, id);
      }
      if (req.method === "GET") return this.handleSchSymbolsQuery(req, res, null, id);
      return this.handleSchSymbolPlace(req, res, null, id);
    }
    if (action === "graphics" || action === "graphic") {
      const sub = (parts[2] || "").toLowerCase();
      if (sub === "update") return this.handleSchGraphicUpdate(req, res, null, id);
      if (sub === "delete" || req.method === "DELETE") {
        return this.handleSchGraphicDelete(req, res, null, id);
      }
      if (req.method === "GET") return this.handleSchGraphicsQuery(req, res, null, id);
      if (req.method === "PATCH" || req.method === "PUT") {
        return this.handleSchGraphicUpdate(req, res, null, id);
      }
      return this.handleSchGraphicPlace(req, res, null, id);
    }
    if (action === "blocks" || action === "block") {
      const sub = (parts[2] || "").toLowerCase();
      if (sub === "move") return this.handleSchBlockMove(req, res, null, id);
      if (sub === "delete" || req.method === "DELETE") {
        return this.handleSchBlockDelete(req, res, null, id);
      }
      if (req.method === "GET") return this.handleSchBlocksQuery(req, res, null, id);
      return this.handleSchBlockPlace(req, res, null, id);
    }
    if (
      action === "netlist" ||
      (action === "export" && (parts[2] || "").toLowerCase() === "netlist")
    ) {
      return this.handleSchNetlist(req, res, null, id);
    }
    if (action === "discard") {
      if (req.method !== "POST") {
        writeJSON(res, { ok: false, error: "POST only" }, 405);
        return;
      }
      try {
        const rec = this.requireEditableSession(id);
        if (path.extname(rec.board).toLowerCase() !== ".hqpcbx")
          throw boardError(403, "discard requires a .hqpcbx project");
        this.sessions.documents.discard(rec.board);
        this.afterBoardEdit(id, "board.discard");
        writeJSON(res, { ok: true, session: id });
      } catch (error) {
        this.writeBoardError(res, error);
      }
      return;
    }
    if (action === "undo" || action === "redo") {
      if (req.method !== "POST") {
        writeJSON(res, { ok: false, error: "POST only" }, 405);
        return;
      }
      try {
        const rec = this.requireEditableSession(id);
        if (path.extname(rec.board).toLowerCase() !== ".hqpcbx")
          throw boardError(403, action + " requires a writable .hqpcbx project");
        const step = await this.applyHistoryStep(rec, action);
        writeJSON(res, { ok: true, session: id, action, ...step.history, version: step.version });
      } catch (error) {
        this.writeBoardError(res, error);
      }
      return;
    }
    if (action === "save") {
      const rec = this.sessions.get(id);
      if (rec && path.extname(rec.board).toLowerCase() === ".hqsch") {
        return this.handleSchSave(req, res, null, id);
      }
      return this.handlePcbSave(req, res, null, id);
    }
    if (action === "export" && (parts[2] || "").toLowerCase() === "html") {
      return this.handleExportHtml(req, res, null, "/api/session/export/html", id);
    }
    if (req.method === "GET") {
      const rec = this.sessions.get(id);
      if (!rec) {
        writeJSON(res, { ok: false, error: "unknown session" }, 404);
        return;
      }
      writeJSON(res, {
        ok: true,
        session: this.sessions.toPublic(rec),
        history: this.sessions.documents.historyState(rec.board),
      });
      return;
    }
    if (req.method === "DELETE") {
      const ok = this.sessions.close(id, "rest.delete");
      writeJSON(res, { ok, id }, ok ? 200 : 404);
      return;
    }
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("GET/DELETE only");
  }

  /**
   * 新建、打开工程时，只有明确的 true / "true" / 1 才只读。
   * 省略、false 和试调用占位值都是可写。
   */
  private wantsReadonly(value: unknown): boolean {
    if (value === true || value === 1) return true;
    const text = String(value ?? "").trim().toLowerCase();
    return text === "true" || text === "1";
  }

  /**
   * 解析会话板路径；拒绝 readonly。
   * @param {string} sessionId
   * @returns {import('../session/hub').SessionRec}
   */
  requireEditableSession(sessionId) {
    if (!this.sessions) throw boardError(500, "sessions disabled");
    if (!sessionId) throw boardError(400, "missing session");
    const rec = this.sessions.get(sessionId);
    if (!rec) throw boardError(404, "unknown session: " + sessionId);
    if (rec.readonly) throw boardError(403, "session is readonly");
    return rec;
  }

  private sessionDraft(id: string | undefined) {
    const rec = id ? this.sessions?.get(id) : null;
    return rec && this.sessions?.documents.get(rec.board);
  }

  resolveReadableBoard(sessionParam: string | null, pathParam: string | null) {
    const sid = String(sessionParam || "").trim();
    const p = String(pathParam || "").trim();
    if (sid) {
      if (!this.sessions) throw boardError(500, "sessions disabled");
      const rec = this.sessions.get(sid);
      if (!rec) throw boardError(404, "unknown session: " + sid);
      if (!this.sessions.documents.get(rec.board) && !fs.existsSync(rec.board)) {
        throw boardError(404, "board not found: " + rec.board);
      }
      return { session: rec, board: rec.board };
    }
    if (p) {
      const abs = path.resolve(p);
      try {
        validateBoardPath(abs);
      } catch (err) {
        throw boardError(400, err instanceof Error ? err.message : String(err));
      }
      if (!fs.existsSync(abs)) {
        throw boardError(404, "board not found: " + abs);
      }
      return { session: null, board: abs };
    }
    if (this.sessions && this.sessions.mode === "single" && this.sessions.currentId) {
      const rec = this.sessions.get(this.sessions.currentId);
      if (rec) {
        if (!this.sessions.documents.get(rec.board) && !fs.existsSync(rec.board)) {
          throw boardError(404, "board not found: " + rec.board);
        }
        return { session: rec, board: rec.board };
      }
    }
    throw boardError(400, "missing session= or path=");
  }

  private boardHubs(file: string) {
    const target = safeRealpath(file);
    const hubs = new Set([this.sse]);
    for (const rec of this.sessions!.map.values())
      if (safeRealpath(rec.board) === target) hubs.add(rec.sse);
    return hubs;
  }

  private sceneVersion(file: string, draft?: { version: number }) {
    if (draft) return "draft-" + draft.version;
    const stat = fs.statSync(file, { bigint: true });
    return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
  }

  afterBoardEdit(sessionId: string, reason: string) {
    const rec = this.sessions!.get(sessionId);
    if (!rec) return;
    this.scene.invalidate(rec.board);
    for (const hub of this.boardHubs(rec.board))
      hub.broadcast("scene.reload", { reason, session: sessionId });
  }

  /** HQSch 变更后：清 scene 缓存并向会话 SSE 推送 scene.reload（schview 自动刷新）。 */
  afterSchEdit(sessionId: string, reason: string) {
    const rec = this.sessions?.get(sessionId);
    if (!rec) return;
    this.schScene.clear();
    for (const hub of this.boardHubs(rec.board)) {
      hub.broadcast("scene.reload", { reason, session: sessionId, kind: "sch" });
    }
  }

  private capturePatchBaseline(source: string, hubs: Set<SseHub>) {
    if (![...hubs].some(h => h.patchClients.size)) return undefined;
    try {
      const draft = this.sessions!.documents.get(source);
      const base = this.sceneVersion(source, draft);
      const before = this.scene.snapshot(source, base, draft?.database.project(source));
      return { base, before };
    } catch {
      return undefined;
    }
  }

  private publishBoardDelta<T>(
    source: string,
    sessionId: string,
    reason: string,
    hubs: Set<SseHub>,
    baseline: { base: string; before: CloudScene } | undefined,
    result?: T,
    fastPatch?: (scene: CloudScene, result: T) => ReturnType<typeof moveInteriorVia>,
  ) {
    let patch;
    if (baseline) {
      try {
        const draft = this.sessions!.documents.get(source)!;
        const revision = this.sceneVersion(source, draft);
        const fast = result !== undefined ? fastPatch?.(baseline.before, result) : undefined;
        if (fast) this.scene.remember(source, revision, fast.scene);
        const delta = fast?.patch ?? diffScene(
          baseline.before,
          this.scene.snapshot(source, revision, draft.database.project(source)),
        );
        patch = { ...delta, base: baseline.base, revision, reason, session: sessionId };
      } catch { /* The edit is committed even if patch projection fails. */ }
    }
    if (!patch) this.scene.invalidate(source);
    for (const hub of hubs) {
      if (patch && hub.patchClients.size) hub.broadcast("scene.patch", patch, "patch");
      hub.broadcast("scene.reload", { reason, session: sessionId }, patch ? "legacy" : undefined);
    }
  }

  private applyHistoryStep(
    rec: import("../session/hub").SessionRec,
    dir: "undo" | "redo",
  ) {
    const source = rec.board;
    return withBoardFileLock(source, () => {
      if (this.sessions?.get(rec.id) !== rec || rec.board !== source)
        throw boardError(409, "editing session has changed");
      const hubs = this.boardHubs(source);
      const baseline = this.capturePatchBaseline(source, hubs);
      const documents = this.sessions.documents;
      const step = dir === "undo" ? documents.undo(source) : documents.redo(source);
      this.publishBoardDelta(source, rec.id, "board." + dir, hubs, baseline);
      return step;
    });
  }

  private applyBoardEdit<T>(
    rec: import("../session/hub").SessionRec,
    reason: string,
    edit: (board: BoardEdit) => T,
    source = rec.board,
    fastPatch?: (scene: CloudScene, result: T) => ReturnType<typeof moveInteriorVia>,
  ) {
    return this.applyBoardMutation(rec, reason, (documents) => documents.edit(source, edit), source, fastPatch);
  }

  // Keep both feedback snapshots under the same file lock as the mutation.
  private editWithFeedback<T>(
    rec: import("../session/hub").SessionRec, source: string, reason: string, requested: boolean,
    edit: (board: BoardEdit) => T,
    fastPatch?: (scene: CloudScene, result: T) => ReturnType<typeof moveInteriorVia>,
  ) {
    return this.applyBoardMutation(rec, reason, documents => {
      const settings = requested && this.drcSettingsOf(rec as { drcSettingsService?: InstanceType<typeof DrcSettingsService> }).toJSON();
      const before = requested && documents.readDatabase(source, db => editDrc(db, settings));
      const value = documents.edit(source, edit);
      if (!requested) return { value, feedback: {} };
      try {
        const feedback = documents.readDatabase(source, db => ({
          drcDelta: drcDelta(before, editDrc(db, settings)),
          remainingRatlines: remainingRatlines(db),
        }));
        return { value, feedback };
      } catch {
        // The edit already committed. Never tell the client to retry a successful write.
        return { value, feedback: { feedbackError: "Edit succeeded but feedback is unavailable" } };
      }
    }, source, fastPatch && ((scene, result) => fastPatch(scene, result.value)));
  }

  private applyBoardMutation<T>(
    rec: import("../session/hub").SessionRec,
    reason: string,
    mutate: (documents: import("../session/boardDocuments").BoardDocuments) => T,
    source = rec.board,
    fastPatch?: (scene: CloudScene, result: T) => ReturnType<typeof moveInteriorVia>,
  ) {
    return withBoardFileLock(source, () => {
      if (this.sessions?.get(rec.id) !== rec || rec.board !== source)
        throw boardError(409, "editing session has changed");
      const documents = this.sessions.documents;
      const hubs = this.boardHubs(source);
      const baseline = this.capturePatchBaseline(source, hubs);
      const result = mutate(documents);
      this.publishBoardDelta(source, rec.id, reason, hubs, baseline, result, fastPatch);
      return result;
    });
  }

  /** 长时间纯值计算期间持有工程锁，成功后才发布草稿和画面。 */
  private applyBoardAsyncMutation<T>(
    rec: import("../session/hub").SessionRec, reason: string,
    mutate: (documents: import("../session/boardDocuments").BoardDocuments) => Promise<T>, source = rec.board, mark?: (stage: string) => void,
  ) {
    return withBoardFileLock(source, async () => {
      mark?.("lock");
      if (this.sessions?.get(rec.id) !== rec || rec.board !== source)
        throw boardError(409, "editing session has changed");
      const hubs = this.boardHubs(source), baseline = this.capturePatchBaseline(source, hubs);
      mark?.("baseline");
      const result = await mutate(this.sessions.documents);
      this.publishBoardDelta(source, rec.id, reason, hubs, baseline, result);
      mark?.("notify");
      return result;
    });
  }

  /** 按页面读取当前工程约束，或在工程草稿事务中应用已有记录的改动。 */
  private async handleConstraintSnapshot(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const sid = url.searchParams.get("session") || "";
      if (!sid) throw boardError(400, "session is required");
      const { board, session } = this.resolveReadableBoard(sid, null);
      if (!session || path.extname(board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "约束查看仅支持 .hqpcbx 工程会话");
      const section = url.searchParams.get("section") || "";
      if (req.method === "POST") {
        const rec = this.requireEditableSession(sid);
        const payload = await readJSON(req);
        const edit = await this.applyBoardMutation(rec, "board.constraints",
          (documents) => documents.editDatabase(board, (db) => applyConstraintChanges(db, section, payload)), board);
        writeJSON(res, { ok: true, edit });
        return;
      }
      const snapshot = this.sessions!.documents.readDatabase(board, (db) => {
        if (section === "part") return readConstraintParts(db, session.readonly);
        if (section === "ruleArea") return readRuleAreas(db, session.readonly);
        return readConstraintSnapshot(db, section, session.readonly);
      });
      writeJSON(res, { ok: true, ...snapshot });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 从当前 .hqpcbx 会话查询对象规则，不修改工程。 */
  private handleObjectRule(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const sid = url.searchParams.get("session") || "";
      if (!sid) throw boardError(400, "session is required");
      const { board, session } = this.resolveReadableBoard(sid, null);
      if (!session || path.extname(board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "对象规则查询需要 .hqpcbx 工程会话");
      const result = this.sessions!.documents.readDatabase(board, (db) => readObjectRule(db, url.searchParams));
      writeJSON(res, { ok: true, ...result });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 取会话级 DRC Settings（对齐 V5 工作区 DrcSettingsService）。 */
  private drcSettingsOf(session: { drcSettingsService?: InstanceType<typeof DrcSettingsService> }) {
    if (!session.drcSettingsService) session.drcSettingsService = new DrcSettingsService();
    return session.drcSettingsService;
  }

  /**
   * DRC 需要可写会话。网页用 path= 直开时没有 session=，这里按板路径复用或新建会话。
   */
  private resolveDrcSession(url: URL): { sid: string; board: string; session: { id: string; board: string; drcSettingsService?: InstanceType<typeof DrcSettingsService> } } {
    if (!this.sessions) throw boardError(503, "sessions disabled");
    const sid = String(url.searchParams.get("session") || "").trim();
    if (sid) {
      const resolved = this.resolveReadableBoard(sid, null);
      if (!resolved.session) throw boardError(400, "session is required");
      return { sid: resolved.session.id, board: resolved.board, session: resolved.session as { id: string; board: string } };
    }
    const rawPath = String(url.searchParams.get("path") || "").trim();
    if (!rawPath) throw boardError(400, "session is required");
    const abs = path.resolve(rawPath);
    try {
      validateBoardPath(abs);
    } catch (err) {
      throw boardError(400, err instanceof Error ? err.message : String(err));
    }
    if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
    const key = safeRealpath(abs);
    for (const rec of this.sessions.map.values()) {
      try {
        if (safeRealpath(rec.board) === key) {
          return { sid: rec.id, board: rec.board, session: rec };
        }
      } catch {
        if (path.resolve(rec.board) === abs) return { sid: rec.id, board: rec.board, session: rec };
      }
    }
    const pub = this.sessions.create(abs, { readonly: false });
    const rec = this.sessions.get(pub.id);
    if (!rec) throw boardError(500, "failed to create DRC session");
    return { sid: rec.id, board: rec.board, session: rec };
  }

  /** GET/POST DRC Settings：读取或保存规则勾选快照。 */
  private async handleDrcSettings(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const { sid, board, session } = this.resolveDrcSession(url);
      if (path.extname(board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "DRC 设置仅支持 .hqpcbx 工程会话");
      const svc = this.drcSettingsOf(session);
      if (req.method === "GET") {
        const reset = url.searchParams.get("reset") === "1";
        if (reset) svc.resetToDefault();
        writeJSON(res, { ok: true, session: sid, settings: svc.toJSON() });
        return;
      }
      const body = (await readJSON(req)) as { settings?: unknown; reset?: unknown } | null;
      if (body?.reset) {
        svc.resetToDefault();
        writeJSON(res, { ok: true, session: sid, settings: svc.toJSON() });
        return;
      }
      const saved = svc.saveRuleJson((body?.settings ?? body) as string | object);
      if (!saved.ok) throw boardError(400, ("error" in saved ? saved.error : "") || "DRC settings save failed");
      writeJSON(res, { ok: true, session: sid, settings: svc.toJSON() });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 对当前 .hqpcbx 会话执行 DRC（兼容 V5 Settings 模式与新版 33 规则 AI 路由模式），不修改工程。 */
  private async handleDrcRun(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const { sid, board, session } = this.resolveDrcSession(url);
      if (path.extname(board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "DRC 仅支持 .hqpcbx 工程会话");
      const svc = this.drcSettingsOf(session);
      let drcSettings = svc.toJSON();
      const context = { drcSettings, settingsSource: svc.source };
      if (req.method === "GET" && url.searchParams.get("action") === "catalog") {
        writeJSON(res, { ...describeDrc(context), session: sid });
        return;
      }
      let wantHighlight = false;
      let body: Record<string, unknown> | null = null;
      if (req.method === "POST") {
        const raw = await readJSON(req);
        body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
        wantHighlight = body?.highlight === true;
        if (body?.action === "catalog") {
          writeJSON(res, { ...describeDrc(context), session: sid });
          return;
        }
      }
      const UNIFIED_KEYS = ["action", "rules", "scope", "params", "limit", "levels", "netId", "layer", "bbox", "reviewed", "changedIds", "adRules"];
      const isUnified = !!(body && UNIFIED_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body, k)));
      if (isUnified && body) {
        let highlightId: string | undefined;
        const result = this.sessions!.documents.readDatabase(board, (db) =>
          runDrc(db, body, {
            ...context,
            ...(wantHighlight ? {
              onBoard: (b: any, rows: any[]) => {
                highlightId = drcHighlight.saveSnapshot(sid, board, drcHighlight.createBoardSnapshot(b, rows));
              },
            } : {}),
          }),
        );
        writeJSON(res, { ...result, session: sid, ...(highlightId ? { highlightId } : {}) });
        return;
      }
      if (body?.settings) {
        if (body.save === false) {
          const parsed = previewDrcRuleJson(body.settings as string | object);
          if (!parsed.ok) throw boardError(400, ("error" in parsed ? parsed.error : "") || "DRC settings invalid");
          drcSettings = parsed.settings;
        } else {
          const saved = svc.saveRuleJson(body.settings as string | object);
          if (!saved.ok) throw boardError(400, ("error" in saved ? saved.error : "") || "DRC settings invalid");
          drcSettings = svc.toJSON();
        }
      }
      let highlightId: string | undefined;
      const result = this.sessions!.documents.readDatabase(board, (db) =>
        runDrcAll(db, {
          drcSettings,
          ...(wantHighlight ? {
            onGeometry: (items: any[], rows: any[]) => {
              highlightId = drcHighlight.saveSnapshot(sid, board, drcHighlight.createSnapshot(items, rows));
            },
            onBoard: (b: any, rows: any[]) => {
              highlightId = drcHighlight.saveSnapshot(sid, board, drcHighlight.createBoardSnapshot(b, rows));
            },
          } : {}),
        }),
      );
      writeJSON(res, { ...result, session: sid, settings: drcSettings, ...(highlightId ? { highlightId } : {}) });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 返回选中 DRC 条目中两个对象的几何，用于画布高亮。 */
  private async handleDrcHighlight(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const { sid, board } = this.resolveDrcSession(url);
      if (path.extname(board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "DRC 仅支持 .hqpcbx 工程会话");
      const body = (await readJSON(req)) as { highlightId?: string; row?: Record<string, any> } | null;
      const row = body?.row;
      if (!row || typeof row !== "object") throw boardError(400, "row is required");
      let highlightId = body?.highlightId;
      let snapshot = drcHighlight.getSnapshot(highlightId, sid, board);
      if (!snapshot) {
        snapshot = drcHighlight.createSnapshot([], []);
        highlightId = drcHighlight.saveSnapshot(sid, board, snapshot);
      }
      const current = snapshot;
      const objects = drcHighlight.needsDatabase(current, row)
        ? this.sessions!.documents.readDatabase(board, (db) => drcHighlight.highlightObjects(current, db, row))
        : drcHighlight.highlightObjects(current, null, row);
      writeJSON(res, { ok: true, session: sid, highlightId, objects });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 校验浏览器选中的 PSK 文本，预览阶段不写工程。 */
  private async handleViaPsk(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const session = this.requireEditableSession(url.searchParams.get("session") || "");
      if (path.extname(session.board).toLowerCase() !== ".hqpcbx") throw boardError(403, "需要 .hqpcbx 工程");
      const payload = await readJSON(req) as { text?: unknown } | null;
      const pad = parseCircularPsk(payload?.text);
      writeJSON(res, { ok: true, name: pad.name });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 新建铜区并首次铺铜，BASE 与 ACTUAL 共享同一草稿事务。 */
  private async handleCopperCreate(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const session = this.requireEditableSession(url.searchParams.get("session") || "");
      const source = session.board;
      if (path.extname(source).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "铺铜仅支持 .hqpcbx 工程会话");
      const options = req.method === "GET";
      const result = options
        ? this.sessions!.documents.readDatabase(source, copperCreateOptions)
        : await this.createCopperMutation(req, session, source);
      writeJSON(res, { ok: true, ...result });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  private async createCopperMutation(req: http.IncomingMessage,
    session: import("../session/hub").SessionRec, source: string) {
    const payload = await readJSON(req);
    return this.applyBoardMutation(session, "board.copper.create",
      documents => documents.editDatabase(source, db => createSolidCopper(db, payload)), source);
  }

  /** 重铺会话中的指定铜区或全部动态铜区，整批结果共享一个事务和撤销步骤。 */
  private async handleCopperRepour(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    let tick = performance.now();
    const stages: Record<string, number> = {};
    const mark = (stage: string) => {
      const now = performance.now();
      stages[stage] = now - tick;
      tick = now;
    };
    try {
      const sid = url.searchParams.get("session") || "";
      if (!sid) throw boardError(400, "session is required");
      const rec = this.requireEditableSession(sid);
      const source = rec.board;
      if (path.extname(source).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "铺铜仅支持 .hqpcbx 工程会话");
      if (req.method === "GET") {
        const zones = this.sessions!.documents.readDatabase(source, db => new CopperBatch().list(db),
          ["copper_pour", "copper_pour_geometry", "project_meta"]);
        writeJSON(res, { ok: true, zones });
        return;
      }
      const body = await readJSON(req) as ({ pourId?: unknown; pourIds?: unknown; scope?: unknown; minWidthMm?: unknown }
        & import("../service/copper/options").CornerOptions) | null;
      if (body?.minWidthMm !== undefined && (typeof body.minWidthMm !== "number" ||
          !Number.isFinite(body.minWidthMm) || body.minWidthMm < 0 || body.minWidthMm > 0x7fffffff / 1000000)) {
        throw boardError(400, "最小宽度必须为有效的非负毫米值");
      }
      if (body?.scope != null && body.scope !== "all") throw boardError(400, "scope 仅支持 all");
      const multi = body?.scope === "all" || body?.pourIds != null;
      if (multi && (body?.pourId != null || (body?.scope === "all" && body?.pourIds != null)))
        throw boardError(400, "请仅指定一种重铺目标");
      if (!multi && typeof body?.pourId !== "string") throw boardError(400, "铜区 ID 必须为字符串");
      mark("request");
      const result = await this.applyBoardAsyncMutation(rec, "board.copper.repour", async documents => {
        const batch = new CopperBatch();
        // 工程锁贯穿冻结、计算与发布；外部文件变化必须拒绝旧快照。
        const hash = () => crypto.createHash("sha256").update(fs.readFileSync(source)).digest("hex");
        const before = hash();
        mark("hashBefore");
        const timingMs = { prepare: 0, repour: 0, publish: 0 };
        let related: string[] = [];
        try {
          const results = await documents.computeEdit(source, db => {
            const start = performance.now();
            const ids = body?.scope === "all" ? batch.list(db).map(row => String(row.id)) :
              multi ? body?.pourIds : [body?.pourId];
            const input = batch.prepare(db, ids as string[], body?.minWidthMm, body);
            related = input.related;
            timingMs.prepare = performance.now() - start;
            mark("prepare");
            return input;
          }, async prepared => {
            // 各层并行，整板重铺耗时只取计算阶段的墙钟时间。
            const start = performance.now();
            const computed = await computeCopperLayers(prepared.sources, prepared.completed);
            timingMs.repour = performance.now() - start;
            mark("repour");
            if (this.sessions?.get(rec.id) !== rec || rec.board !== source || hash() !== before)
              throw boardError(409, "铺铜期间工程已变更，请重新执行");
            mark("hashAfter");
            return computed;
          }, (db, prepared, computed) => {
            const start = performance.now();
            const output = batch.publish(db, prepared.sources, computed);
            timingMs.publish = performance.now() - start;
            mark("publish");
            return output;
          }, mark);
          const summary = { completed: results.length, related, timingMs };
          return multi ? { results, ...summary } : { ...results.find(r => r.pourId === body.pourId), ...summary };
        } catch (error) {
          if (error instanceof Error && !("status" in error)) throw boardError(409, error.message);
          throw error;
        }
      }, source, mark);
      mark("unlock");
      writeJSON(res, { ok: true, ...result, stages });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 读取当前工程图形线，新增与改宽共用草稿事务和场景推送。 */
  private async handlePcbLine(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "GET" && req.method !== "POST" && req.method !== "PATCH") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const sid = url.searchParams.get("session") || "";
      if (req.method === "GET") {
        if (!sid) throw boardError(400, "session is required");
        const { board } = this.resolveReadableBoard(sid, null);
        if (path.extname(board).toLowerCase() !== ".hqpcbx") throw boardError(403, "requires .hqpcbx");
        const lines = this.sessions!.documents.readDatabase(board, db =>
          queryLineFiguresSql(db, url.searchParams.get("id"), this.parsePositiveLimit(url)));
        writeJSON(res, { ok: true, lines });
        return;
      }
      const session = this.requireEditableSession(sid);
      if (path.extname(session.board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "editing requires writable .hqpcbx");
      const body = await readJSON(req).catch(() => { throw boardError(400, "bad json"); });
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw boardError(400, "request body must be a JSON object");
      const input = body as Record<string, unknown>;
      const create = req.method === "POST";
      const line = await this.applyBoardEdit(session, create ? "board.line.create" : "board.line.update",
        board => create ? appendLineFigure(board, input.layerId, input.points, input.width)
          : updateLineFigureWidth(board, input.id, input.width));
      writeJSON(res, { ok: true, line }, create ? 201 : 200);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** 从 .hqpcbx 会话读取设计规则或将修改写入工程草稿。 */
  private async handleDesignRules(req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    section: "width" | "diff" | "spacing" | "via" | AdditionalRuleSection) {
    if (req.method !== "GET" && (req.method !== "POST" || section === "length")) {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const sid = url.searchParams.get("session") || "";
      if (!sid) throw boardError(400, "session is required");
      const { board, session } = this.resolveReadableBoard(sid, null);
      if (!session || path.extname(board).toLowerCase() !== ".hqpcbx")
        throw boardError(403, "设计规则仅支持 .hqpcbx 工程会话");
      if (req.method === "GET") {
        const snapshot = this.sessions!.documents.readDatabase(board, (db) => {
          if (section === "spacing") return readSpacingRules(db, session.readonly);
          if (section === "via") return readViaRules(db, session.readonly);
          if (section === "width" || section === "diff") return readTrackWidthRules(db, session.readonly, section === "diff");
          return readAdditionalRules(db, section, session.readonly);
        });
        writeJSON(res, { ok: true, ...snapshot });
        return;
      }
      const rec = this.requireEditableSession(sid);
      const payload = await readJSON(req);
      const snapshot = await this.applyBoardMutation(rec, `board.rules.${section}`,
        (documents) => documents.editDatabase(board, (db) => {
          if (section === "spacing") return applySpacingRules(db, payload);
          if (section === "via") return applyViaRules(db, payload);
          if (section === "width" || section === "diff") return applyTrackWidthRules(db, payload, section === "diff");
          return applyAdditionalRules(db, section, payload);
        }), board);
      writeJSON(res, { ok: true, ...snapshot });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  parsePositiveLimit(url: URL): number {
    if (!url.searchParams.has("limit")) return Infinity;
    const rawLimit = String(url.searchParams.get("limit") || "").trim();
    if (!/^\d+$/.test(rawLimit)) {
      throw boardError(400, "limit must be a positive integer");
    }
    const limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw boardError(400, "limit must be a positive integer");
    }
    return limit;
  }

  async readEditableBodyAndSession(
    req: import("http").IncomingMessage,
    url: URL,
  ) {
    let rawBody: unknown;
    try {
      rawBody = await readJSON(req);
    } catch {
      throw boardError(400, "bad json");
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw boardError(400, "request body must be a JSON object");
    }
    const body = rawBody as Record<string, unknown>;
    const rawSid =
      body.session !== undefined
        ? body.session
        : (url.searchParams.get("session") ?? "");
    if (typeof rawSid !== "string") {
      throw boardError(400, "session must be a string");
    }
    const sid = rawSid.trim();
    const rec = this.requireEditableSession(sid);
    if (path.extname(rec.board).toLowerCase() !== ".hqpcbx") {
      throw boardError(403, "editing requires writable .hqpcbx");
    }
    return { body, rec };
  }

  writeBoardError(res: import("http").ServerResponse, error: unknown) {
    const status = error instanceof BoardError ? error.status : 500;
    writeJSON(
      res,
      {
        ok: false,
        ...(error instanceof BoardError && error.details?.gate && { details: error.details }),
        error: error instanceof Error ? error.message : String(error),
      },
      status,
    );
  }

  async handleMetadata(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    url: URL,
  ) {
    if (req.method !== "GET") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const { board, session } = this.resolveReadableBoard(
        url.searchParams.get("session"),
        url.searchParams.get("path"),
      );
      if (this.sessions && path.extname(board).toLowerCase() === ".hqpcbx") {
        writeJSON(res, {
          ok: true,
          ...this.sessions.documents.readDatabase(board, (db) => queryBoardMetadataSql(db)),
        });
        return;
      }
      const project = this.sessionDraft(session?.id)?.database.project(board) ?? loadProject(board);
      writeJSON(res, { ok: true, ...listBoardMetadata(project) });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleComponentFootprint(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const scope = (rec: { id: string; board: string; createdAt: string }) =>
      JSON.stringify([rec.id, safeRealpath(rec.board), rec.createdAt]);
    try {
      if (req.method === "GET") {
        const sid = url.searchParams.get("session");
        if (!sid) throw boardError(400, "session is required");
        const { session, board } = this.resolveReadableBoard(sid, null);
        if (path.extname(board).toLowerCase() !== ".hqpcbx") throw boardError(400, "footprint editing requires .hqpcbx");
        const targetId = url.searchParams.get("id");
        const result = this.sessions
          ? this.sessions.documents.readDatabase(board, (db) => readComponentFootprintSql(db, targetId, scope(session!)))
          : readComponentFootprint(new BoardEdit(fs.readFileSync(board, "utf8")), targetId, scope(session!));
        writeJSON(res, { ok: true, ...result });
      } else if (req.method === "POST") {
        const { body, rec } = await this.readEditableBodyAndSession(req, url);
        const result = await this.applyBoardEdit(
          rec, "component.footprint", board => editComponentFootprint(board, body, scope(rec)),
        );
        writeJSON(res, { ok: true, ...result });
      } else {
        writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      }
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleComponents(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    url: URL,
    defaultPatchMove = false,
  ) {
    if (req.method !== "GET" && req.method !== "POST" && req.method !== "PATCH") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      if (req.method === "GET") {
        const { board, session } = this.resolveReadableBoard(
          url.searchParams.get("session"),
          url.searchParams.get("path"),
        );
        const id = url.searchParams.get("id");
        const ref = url.searchParams.get("ref");
        const limit = this.parsePositiveLimit(url);
        if (this.sessions && path.extname(board).toLowerCase() === ".hqpcbx") {
          writeJSON(res, {
            ok: true,
            ...this.sessions.documents.readDatabase(board, (db) => queryComponentsSql(db, { id, ref, limit })),
          });
          return;
        }
        const project = this.sessionDraft(session?.id)?.database.project(board) ?? loadProject(board);
        const rows = project
          .rows("component_instance")
          .filter(
            (row) =>
              (!id || row.id === id) &&
              (!ref || row.refdes.toLowerCase().startsWith(ref.toLowerCase())),
          );
        const items = rows.slice(0, limit);
        writeJSON(res, {
          ok: true,
          total: rows.length,
          count: items.length,
          components: items.map(componentView),
        });
        return;
      }

      const { body, rec } = await this.readEditableBodyAndSession(req, url);
      if ((req.method === "PATCH" || defaultPatchMove) && body.action === undefined) {
        body.action = "move";
      }
      const source = rec.board;
      const prepared = await prepareComponentPlacement(body);
      const { value: component, feedback } = await this.editWithFeedback(
        rec, source, "component." + String(body.action || ""),
        body.feedback === true || url.searchParams.get("feedback") === "1",
        (board) => {
          const comp = editComponent(board, prepared.args);
          if ("id" in comp) {
            const compRow = board
              .rows("component_instance")
              .find((r) => r.id === comp.id);
            if (compRow && prepared.componentAttrs) {
              mergeComponentAttrs(compRow, prepared.componentAttrs);
            }
            if (compRow && prepared.stepBytes) {
              attachStepToComponent(
                board,
                compRow,
                prepared.stepBytes,
                prepared.stepName || compRow.package_name || compRow.refdes,
              );
            }
            if (compRow && (prepared.args.action === "place" || (prepared.args.action === "move" &&
                ["x", "y", "dx", "dy", "angle", "side"].some(key => prepared.args[key] !== undefined)))) {
              checkComponentPlacement(board, compRow);
            }
            if (compRow) return componentView(compRow);
          }
          return comp;
        },
      );
      writeJSON(res, {
        ok: true,
        session: rec.id,
        component,
        ...feedback,
        ...(prepared.warnings && { warnings: prepared.warnings }),
        ...(prepared.libraryPart && {
          libraryPart: prepared.libraryPart,
          hasStep: Boolean(prepared.stepBytes),
        }),
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleViaStitch(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    url: URL,
  ) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
        throw boardError(400, "dryRun must be a boolean");
      }
      const sidRaw =
        body.session !== undefined ? body.session : url.searchParams.get("session");
      if (sidRaw !== null && sidRaw !== undefined && typeof sidRaw !== "string") {
        throw boardError(400, "session must be a string");
      }
      if (body.path !== undefined && typeof body.path !== "string") {
        throw boardError(400, "path must be a string");
      }
      if (body.dryRun === true) {
        const sid = typeof sidRaw === "string" ? sidRaw.trim() || null : null;
        const boardPath =
          typeof body.path === "string"
            ? body.path.trim() || null
            : url.searchParams.get("path");
        const { board, session } = this.resolveReadableBoard(sid, boardPath);
        if (path.extname(board).toLowerCase() !== ".hqpcbx") {
          throw boardError(400, "via stitch requires a .hqpcbx project");
        }
        const doc =
          this.sessionDraft(session?.id)?.database.readBoard() ??
          new BoardEdit(fs.readFileSync(board, "utf8"));
        const result = stitchVias(doc, body);
        writeJSON(res, {
          ok: true,
          ...(session ? { session: session.id } : {}),
          ...result,
        });
        return;
      }
      const sid = typeof sidRaw === "string" ? sidRaw.trim() : "";
      const rec = this.requireEditableSession(sid);
      if (path.extname(rec.board).toLowerCase() !== ".hqpcbx") {
        throw boardError(403, "editing requires writable .hqpcbx");
      }
      const result = await this.applyBoardEdit(
        rec,
        "via.stitch",
        (board) => stitchVias(board, body),
        rec.board,
      );
      writeJSON(res, {
        ok: true,
        session: rec.id,
        ...result,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleVias(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    url: URL,
  ) {
    if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      if (req.method === "GET") {
        const { board, session } = this.resolveReadableBoard(
          url.searchParams.get("session"),
          url.searchParams.get("path"),
        );
        const id = url.searchParams.get("id");
        const netId = url.searchParams.get("netId");
        const limit = this.parsePositiveLimit(url);
        if (this.sessions && path.extname(board).toLowerCase() === ".hqpcbx") {
          writeJSON(res, {
            ok: true,
            ...this.sessions.documents.readDatabase(board, (db) => queryViasSql(db, { id, netId, limit })),
          });
          return;
        }
        const project = this.sessionDraft(session?.id)?.database.project(board) ?? loadProject(board);
        const drills = viaDrillDiameters(project);
        const rows = project
          .rows("via")
          .filter(
            (row) =>
              (!id || row.id === id) && (!netId || row.net_id === netId),
          );
        const items = rows.slice(0, limit);
        writeJSON(res, {
          ok: true,
          total: rows.length,
          count: items.length,
          vias: items.map((r) => viaView(r, drills.get(r.padstackdef_id))),
        });
        return;
      }

      const { body, rec } = await this.readEditableBodyAndSession(req, url);
      if (req.method === "DELETE") {
        const id = url.searchParams.get("id");
        if ((body.action !== undefined && body.action !== "delete") ||
            (id !== null && body.id !== undefined && id !== body.id)) {
          throw boardError(400, "conflicting via delete request");
        }
        body.action = "delete";
        if (body.id === undefined && id !== null) body.id = id;
      } else if (body.action === undefined && body.id === undefined && body.x !== undefined && body.y !== undefined) {
        body.action = "add";
      }
      const { value: result, feedback } = await this.editWithFeedback(
        rec, rec.board, "via." + String(body.action || ""),
        body.feedback === true || url.searchParams.get("feedback") === "1",
        board => {
          const change = editViaDetailed(board, body);
          const changedGeometry = body.action === "add" || body.action === "move" ||
            (body.action === "update" && ["padstack", "padstackId", "fromLayer", "toLayer", "drillMm", "padMm"]
              .some(key => body[key] !== undefined));
          if (changedGeometry && "padDiameter" in change.via) {
            checkViaPlacement(board, change.via);
            // updateVia and rerouting already check their proposed destination.
            if (body.action === "add" || (body.action === "move" && !body.rerouteConnected)) {
              const via = board.table("via").lookup("id", change.via.id)[0];
              const clearance = copperClearance(board, undefined, createViaLayerRadiusLookup(board));
              if (!clearance.canPlaceVia(via, { x: +via.x_mm, y: +via.y_mm })) {
                throw boardError(409, "insufficient copper clearance at via destination", { gate: "via_clearance" });
              }
            }
          }
          return change;
        },
        (scene, change) => {
          if (body.action === "move" && !body.rerouteConnected && "x" in change.via)
            return moveInteriorVia(scene, change.via.id, change.via.x, change.via.y);
        },
      );
      writeJSON(res, {
        ok: true,
        session: rec.id,
        via: result.via,
        ...feedback,
        ...(result.affectedTracks !== undefined
          ? { affectedTracks: result.affectedTracks }
          : {}),
        ...(result.detachedTracks !== undefined
          ? { detachedTracks: result.detachedTracks }
          : {}),
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleTrackSlide(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    url: URL,
  ) {
    if (req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const { body, rec } = await this.readEditableBodyAndSession(req, url);
      const track = await this.applyBoardEdit(
        rec, "track.slide", board => slideTrack(board, body),
      );
      writeJSON(res, {
        ok: true,
        session: rec.id,
        track,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET/POST 导出 HQPCB 网表（.vnt XML）。
   * 对齐 yuanlitu VxNetlist::ExportMars（工具 → 生成网表 → HQPCB）。
   * query/body: session= 或 path=；可选 out= 落盘；format=json 返回结构化对象。
   */
  async handleSchNetlist(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET or POST");
      return;
    }
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        const raw = await readJSON(req);
        body =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
      } catch {
        writeJSON(res, { ok: false, error: "bad json" }, 400);
        return;
      }
    }
    const sessionParam =
      forcedSession ||
      String(
        (body && (body.session || body.sessionId)) ||
          (u && u.searchParams.get("session")) ||
          ""
      ).trim();
    const pathParam = String(
      (body && (body.path || body.board)) ||
        (u && (u.searchParams.get("path") || u.searchParams.get("board"))) ||
        ""
    ).trim();

    let abs = "";
    let sessionId = "";
    try {
      const resolved = this.resolveReadableBoard(
        sessionParam || null,
        pathParam || null
      );
      abs = resolved.board;
      sessionId = resolved.session ? resolved.session.id : "";
    } catch (e) {
      const err = e as { status?: number; message?: string };
      writeJSON(
        res,
        { ok: false, error: String(err.message || e) },
        err.status || 400
      );
      return;
    }
    if (!isHqschPath(abs)) {
      writeJSON(res, { ok: false, error: "only .HQSch supported for HQPCB netlist" }, 400);
      return;
    }

    let outPath = "";
    try {
      outPath = pickOutputPath(body, u || undefined, [".vnt", ".xml"]);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(e instanceof Error ? e.message : e),
        },
        400
      );
      return;
    }

    const formatRaw = String(
      (body && body.format) || (u && u.searchParams.get("format")) || ""
    )
      .trim()
      .toLowerCase();
    const wantJson =
      formatRaw === "json" ||
      formatRaw === "object" ||
      String((body && body.json) || "") === "1";

    try {
      const { xml, netlist } = exportHqpcbNetlist(abs);
      if (outPath) {
        writeFileAtomic(outPath, Buffer.from(xml, "utf8"));
        writeJSON(res, {
          ok: true,
          format: "hqpcb",
          path: outPath,
          bytes: Buffer.byteLength(xml, "utf8"),
          board: abs,
          session: sessionId || undefined,
          counts: {
            packages: netlist.packages.length,
            components: netlist.components.length,
            nets: netlist.nets.length,
          },
        });
        return;
      }
      if (wantJson) {
        writeJSON(res, {
          ok: true,
          format: "hqpcb",
          board: abs,
          session: sessionId || undefined,
          netlist,
        });
        return;
      }
      const base = path.basename(abs, path.extname(abs)) || "netlist";
      const buf = Buffer.from(xml, "utf8");
      const headers: Record<string, string | number> = {
        "Content-Type": "application/xml; charset=utf-8",
        "Content-Disposition": 'attachment; filename="' + base + '.vnt"',
        "Content-Length": buf.length,
        "Cache-Control": "no-store",
        "X-SCH-Path": abs,
        "X-SCH-Netlist-Format": "hqpcb",
      };
      if (sessionId) headers["X-SCH-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(buf);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET 列举页；POST 新建空白页。
   * GET query: session|path
   * POST body: {session, schematic?, page|name?, paper?}
   */
  async handleSchPages(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method === "GET") {
      try {
        const url = u || new URL(req.url || "/", "http://127.0.0.1");
        const sid = String(
          forcedSession || url.searchParams.get("session") || ""
        ).trim();
        const pathParam = String(url.searchParams.get("path") || "").trim();
        const { board, session } = this.resolveReadableBoard(
          sid || null,
          pathParam || null
        );
        if (!isHqschPath(board)) {
          throw boardError(400, "only .HQSch supported for /api/sch/pages");
        }
        const pages = listSchPages(board);
        writeJSON(res, {
          ok: true,
          board,
          session: session?.id || sid || undefined,
          count: pages.length,
          pages,
        });
      } catch (error) {
        this.writeBoardError(res, error);
      }
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/POST/DELETE only");
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await readJSON(req);
      body =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
    } catch (_) {
      body = {};
    }
    try {
      const sid = String(
        forcedSession ||
          (body.session !== undefined
            ? body.session
            : body.sessionId !== undefined
              ? body.sessionId
              : (u && u.searchParams.get("session")) || "")
      ).trim();
      if (!sid) throw boardError(400, "session must be a string");
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const created = addSchPage(rec.board, {
        schematic:
          typeof body.schematic === "string"
            ? body.schematic
            : typeof body.sch === "string"
              ? body.sch
              : undefined,
        page:
          typeof body.page === "string"
            ? body.page
            : typeof body.name === "string"
              ? body.name
              : undefined,
        paper: typeof body.paper === "string" ? body.paper : undefined,
      });
      this.afterSchEdit(sid, "sch.page.add");
      writeJSON(
        res,
        {
          ok: true,
          session: sid,
          board: rec.board,
          ...created,
        },
        201
      );
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * DELETE /api/sch/pages 或 POST /api/sch/page/delete — 删除页面。
   * body/query: {session, schematic?, page|name}；编辑后 SSE `sch.page.delete`。
   */
  async handleSchPageDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "DELETE" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("DELETE or POST only");
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await readJSON(req);
      body =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
    } catch (_) {
      body = {};
    }
    try {
      const sid = String(
        forcedSession ||
          (body.session !== undefined
            ? body.session
            : body.sessionId !== undefined
              ? body.sessionId
              : (u && u.searchParams.get("session")) || "")
      ).trim();
      if (!sid) throw boardError(400, "session must be a string");
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const page =
        (typeof body.page === "string" && body.page) ||
        (typeof body.name === "string" && body.name) ||
        u?.searchParams.get("page") ||
        u?.searchParams.get("name") ||
        undefined;
      const removed = deleteSchPage(rec.board, {
        schematic:
          typeof body.schematic === "string"
            ? body.schematic
            : typeof body.sch === "string"
              ? body.sch
              : u?.searchParams.get("schematic") ||
                u?.searchParams.get("sch") ||
                undefined,
        page: page || undefined,
      });
      this.afterSchEdit(sid, "sch.page.delete");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...removed,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST 重命名页面。body: {session, schematic?, page|from, name|to}
   */
  async handleSchPageRename(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST" && req.method !== "PATCH") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST/PATCH only");
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await readJSON(req);
      body =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
    } catch (_) {
      body = {};
    }
    try {
      const sid = String(
        forcedSession ||
          (body.session !== undefined
            ? body.session
            : body.sessionId !== undefined
              ? body.sessionId
              : (u && u.searchParams.get("session")) || "")
      ).trim();
      if (!sid) throw boardError(400, "session must be a string");
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const renamed = renameSchPage(rec.board, {
        schematic:
          typeof body.schematic === "string"
            ? body.schematic
            : typeof body.sch === "string"
              ? body.sch
              : undefined,
        page: typeof body.page === "string" ? body.page : undefined,
        from: typeof body.from === "string" ? body.from : undefined,
        old: typeof body.old === "string" ? body.old : undefined,
        name: typeof body.name === "string" ? body.name : undefined,
        to: typeof body.to === "string" ? body.to : undefined,
        new: typeof body.new === "string" ? body.new : undefined,
      });
      this.afterSchEdit(sid, "sch.page.rename");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...renamed,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET /api/sch/pins — 纸面管脚热点（mil，Y 向下）。
   * query: session|path、page?、ref?、number?、name?
   */
  async handleSchPins(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(
        forcedSession || url.searchParams.get("session") || ""
      ).trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(
        sid || null,
        pathParam || null
      );
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported for /api/sch/pins");
      }
      const page = String(url.searchParams.get("page") || "").trim();
      const ref = String(url.searchParams.get("ref") || "").trim();
      const number = String(
        url.searchParams.get("number") || url.searchParams.get("pin") || ""
      ).trim();
      const name = String(url.searchParams.get("name") || "").trim();
      const doc = loadHqschScene(board, { dark: false });
      const pins = listSchPinsFromScene(doc, { page, ref, number, name });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: pins.length,
        pins,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET /api/sch/wires — 纸面导线段与端点（mil，Y 向下）。
   * query: session|path、page?、net?
   */
  async handleSchWiresQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(
        forcedSession || url.searchParams.get("session") || ""
      ).trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(
        sid || null,
        pathParam || null
      );
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported for GET /api/sch/wires");
      }
      const page = String(url.searchParams.get("page") || "").trim();
      const netParam = url.searchParams.get("net");
      const doc = loadHqschScene(board, { dark: false });
      const wires = listSchWiresFromScene(doc, {
        page,
        ...(netParam !== null ? { net: netParam } : {}),
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: wires.length,
        wires,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST 放置原理图导线。body: {session, page?, points|x1,y1,x2,y2, net?, snap_to_grid?, grid?}（mil，Y 向下）
   * 对齐 yuanlitu ObjPlaceService.PlaceWire / SchConsole place_wire。
   */
  async handleSchWire(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const placed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return placeSchWire(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: body.page as string | undefined,
          points: body.points,
          x1: body.x1,
          y1: body.y1,
          x2: body.x2,
          y2: body.y2,
          net: body.net,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.wire");
      const wire =
        placed.segments.length === 1
          ? {
              id: placed.segments[0].id,
              net: placed.net,
              schematic: placed.schematic,
              page: placed.page,
              start: placed.segments[0].start,
              end: placed.segments[0].end,
            }
          : {
              net: placed.net,
              schematic: placed.schematic,
              page: placed.page,
              segments: placed.segments.map((s) => ({
                id: s.id,
                net: s.net,
                start: s.start,
                end: s.end,
              })),
            };
      writeJSON(
        res,
        { ok: true, session: sid, board: rec.board, wire, segments: placed.segments.map((s) => ({
          id: s.id,
          net: s.net,
          start: s.start,
          end: s.end,
        })) },
        201
      );
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * DELETE /api/sch/wire 或 POST /api/sch/wire/delete — 删除导线（按 id / ids，或端点）。
   * 编辑后 SSE `scene.reload`（reason=`sch.wire.delete`）推到 schview。
   */
  async handleSchWireDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "DELETE" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("DELETE or POST only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const idFromQuery = u?.searchParams.get("id");
      const idsFromQuery = u?.searchParams.get("ids");
      let ids: unknown = body.ids;
      if (ids === undefined && idsFromQuery) {
        ids = idsFromQuery
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s));
      }
      const id =
        body.id !== undefined
          ? body.id
          : idFromQuery !== null && idFromQuery !== undefined && idFromQuery !== ""
            ? Number(idFromQuery)
            : undefined;
      const removed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return deleteSchWire(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: (body.page as string | undefined) || u?.searchParams.get("page") || undefined,
          id,
          ids,
          x1: body.x1 ?? (u ? u.searchParams.get("x1") : undefined),
          y1: body.y1 ?? (u ? u.searchParams.get("y1") : undefined),
          x2: body.x2 ?? (u ? u.searchParams.get("x2") : undefined),
          y2: body.y2 ?? (u ? u.searchParams.get("y2") : undefined),
        });
      });
      this.afterSchEdit(sid, "sch.wire.delete");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        schematic: removed.schematic,
        page: removed.page,
        deleted: removed.deleted.map((s) => ({
          id: s.id,
          net: s.net,
          start: s.start,
          end: s.end,
        })),
        count: removed.deleted.length,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * 解析新建库对象目标：libPath → HQSchLib；session → 会话板卡 design cache。
   */
  private resolveLibEditTarget(
    body: Record<string, unknown>,
    u?: URL | null,
    forcedSession?: string
  ): { sid: string | null; targetPath: string; mode: "hqschlib" | "cache" } {
    const libPath = String(
      body.libPath ?? body.library ?? body.path ?? (u && u.searchParams.get("path")) ?? ""
    ).trim();
    const rawSid =
      forcedSession ||
      (body.session !== undefined
        ? body.session
        : body.sessionId !== undefined
          ? body.sessionId
          : (u && u.searchParams.get("session")) || "");
    const sid = typeof rawSid === "string" ? rawSid.trim() : "";
    if (libPath) {
      const abs = path.resolve(libPath);
      const ext = path.extname(abs).toLowerCase();
      if (ext === ".hqschlib") return { sid: sid || null, targetPath: abs, mode: "hqschlib" };
      if (ext === ".hqsch") {
        if (!sid) throw boardError(400, "editing .HQSch cache requires session");
        const rec = this.requireEditableSession(sid);
        if (path.resolve(rec.board) !== abs) {
          throw boardError(403, "path must match editable session board");
        }
        return { sid, targetPath: abs, mode: "cache" };
      }
      throw boardError(400, "libPath must be .HQSchLib or session .HQSch");
    }
    if (!sid) throw boardError(400, "provide libPath (.HQSchLib) or session");
    const rec = this.requireEditableSession(sid);
    if (!isHqschPath(rec.board)) {
      throw boardError(403, "editing requires writable .HQSch");
    }
    return { sid, targetPath: rec.board, mode: "cache" };
  }

  /** GET /api/sch/lib?path= — 列举 HQSchLib / HQSch cache 条目。 */
  async handleSchLibList(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const sid = String(url.searchParams.get("session") || "").trim();
      let board = pathParam;
      if (!board && sid) {
        const rec = this.sessions?.get(sid);
        if (!rec) throw boardError(404, "unknown session");
        board = rec.board;
      }
      if (!board) throw boardError(400, "provide path= or session=");
      const abs = path.resolve(board);
      const entries = listLibEntries(abs);
      writeJSON(res, {
        ok: true,
        path: abs,
        count: entries.length,
        entries,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /** POST /api/sch/lib 或 /api/sch/lib/new — 新建空白 .HQSchLib。 */
  async handleSchLibCreate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const created = createHqschLib({
        path: body.path ?? body.libPath ?? (u && u.searchParams.get("path")),
        overwrite: body.overwrite,
      });
      writeJSON(res, { ok: true, ...created }, created.created ? 201 : 200);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/lib/part — 新建空白元件（对齐 yuanlitu onNewPart）。
   * 目标：libPath=.HQSchLib 或 session 的 design cache；写 cache 时 SSE。
   */
  async handleSchLibPartCreate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const { sid, targetPath, mode } = this.resolveLibEditTarget(body, u, forcedSession);
      const created = mode === "cache"
        ? await withBoardFileLock(targetPath, () =>
            createLibPart(targetPath, mode, body)
          )
        : createLibPart(targetPath, mode, body);
      if (sid && mode === "cache") this.afterSchEdit(sid, "sch.lib.part");
      writeJSON(res, { ok: true, session: sid || undefined, part: created }, 201);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/lib/symbol — 新建连接符号（对齐 yuanlitu onNewSymbol）。
   */
  async handleSchLibSymbolCreate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const { sid, targetPath, mode } = this.resolveLibEditTarget(body, u, forcedSession);
      const created = mode === "cache"
        ? await withBoardFileLock(targetPath, () =>
            createLibSymbol(targetPath, mode, body)
          )
        : createLibSymbol(targetPath, mode, body);
      if (sid && mode === "cache") this.afterSchEdit(sid, "sch.lib.symbol");
      writeJSON(res, { ok: true, session: sid || undefined, symbol: created }, 201);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET /api/sch/parts — 列举纸面元件实例（mil，Y 向下）。
   */
  async handleSchPartsQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(
        forcedSession || url.searchParams.get("session") || ""
      ).trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(
        sid || null,
        pathParam || null
      );
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported for GET /api/sch/parts");
      }
      const parts = listSchParts(board, {
        schematic: url.searchParams.get("schematic") || undefined,
        page: url.searchParams.get("page") || undefined,
        ref: url.searchParams.get("ref") || undefined,
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: parts.length,
        parts,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/part — 放置元件（HQSchLib / kicad_sym / design cache）。
   * 对齐 yuanlitu place_part；编辑后 SSE `sch.part.place`。
   */
  async handleSchPartPlace(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const placed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return placeSchPart(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: body.page as string | undefined,
          x: body.x,
          y: body.y,
          libPath: body.libPath ?? body.library,
          lib: body.lib,
          part: body.part ?? body.pkg ?? body.name,
          pkg: body.pkg,
          ref: body.ref,
          value: body.value,
          rot: body.rot,
          mirror: body.mirror,
          section: body.section,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.part.place");
      writeJSON(
        res,
        {
          ok: true,
          session: sid,
          board: rec.board,
          part: placed,
        },
        201
      );
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * DELETE /api/sch/part 或 POST /api/sch/part/delete — 按 id/ref 删除元件。
   * SSE `sch.part.delete`。
   */
  async handleSchPartDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "DELETE" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("DELETE or POST only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const removed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return deleteSchPart(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          ref: body.ref ?? (u ? u.searchParams.get("ref") : undefined),
        });
      });
      this.afterSchEdit(sid, "sch.part.delete");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...removed,
        count: removed.deleted.length,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/part/rotate — 旋转元件（rot 0–3，或 delta 档）。
   * portinst hot/start 按档位烘焙。SSE `sch.part.rotate`。
   */
  async handleSchPartRotate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const rotated = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return rotateSchPart(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          ref: body.ref ?? (u ? u.searchParams.get("ref") : undefined),
          rot: body.rot,
          delta: body.delta,
        });
      });
      this.afterSchEdit(sid, "sch.part.rotate");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...rotated,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  // A baseline belongs to the actual session record, never just a reusable session ID.
  // Comparisons are read-only and do not advance the baseline on failure or success.
  async handleSchConnectivity(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== "POST") return writeJSON(res, { ok: false, error: "POST only" }, 405);
    try {
      const body = await readJSON(req).catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body.session !== "string" || !body.session.trim() ||
          (body.action !== "snapshot" && body.action !== "compare")) {
        throw boardError(400, "provide session and action (snapshot or compare)");
      }
      const sid = body.session.trim();
      const rec = this.sessions?.get(sid);
      if (!rec) throw boardError(404, "unknown session");
      const board = rec.board;
      if (!isHqschPath(board)) throw boardError(400, "connectivity requires .HQSch");
      const result = await withBoardFileLock(board, () => {
        if (this.sessions?.get(sid) !== rec || rec.board !== board)
          throw boardError(409, "schematic session has changed");
        const previous = this.schBaselines.get(rec);
        if (body.action === "compare" &&
            (!previous || previous.board !== board || body.token !== previous.token))
          throw boardError(409, "missing or stale connectivity snapshot for this session");
        const netlist = buildHqpcbNetlist(board);
        const counts = { components: netlist.components.length, nets: netlist.nets.length,
          pins: netlist.nets.reduce((total, net) => total + net.nodes.length, 0) };
        if (body.action === "snapshot") {
          const token = crypto.randomUUID();
          this.schBaselines.set(rec, { token, board, netlist });
          return { token, counts };
        }
        return { counts, comparison: compareConnectivity(previous!.netlist, netlist) };
      });
      writeJSON(res, { ok: true, session: sid, ...result });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/part/move — 移动元件。x/y 绝对，或 dx/dy。SSE `sch.part.move`。
   */
  async handleSchPartMove(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      if (body.preserveConnections !== undefined && typeof body.preserveConnections !== "boolean")
        throw boardError(400, "preserveConnections must be a boolean");
      const move = body.preserveConnections === true ? moveSchPartConnected : moveSchPart;
      const board = rec.board;
      const moved = await withBoardFileLock(board, () => {
        if (this.sessions?.get(sid) !== rec || rec.board !== board) {
          throw boardError(409, "editing session has changed");
        }
        return move(board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          ref: body.ref ?? (u ? u.searchParams.get("ref") : undefined),
          x: body.x,
          y: body.y,
          dx: body.dx,
          dy: body.dy,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.part.move");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...moved,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET /api/sch/symbol — 列举纸面连接符号（mil，Y 向下）。
   */
  async handleSchSymbolsQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(
        forcedSession || url.searchParams.get("session") || ""
      ).trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(
        sid || null,
        pathParam || null
      );
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported for GET /api/sch/symbol");
      }
      const symbols = listSchSymbols(board, {
        schematic: url.searchParams.get("schematic") || undefined,
        page: url.searchParams.get("page") || undefined,
        kind: url.searchParams.get("kind") || undefined,
        symbol: url.searchParams.get("symbol") || url.searchParams.get("sym") || undefined,
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: symbols.length,
        symbols,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/symbol — 放置电源/地/离页符/端口。
   * 定义来自 design cache 或 `.HQSchLib`；编辑后 SSE `sch.symbol.place`。
   */
  async handleSchSymbolPlace(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const placed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return placeSchSymbol(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: body.page as string | undefined,
          kind: body.kind ?? body.type,
          symbol: body.symbol ?? body.sym ?? body.name,
          net: body.net as string | undefined,
          libPath: body.libPath ?? body.library,
          lib: body.lib,
          x: body.x,
          y: body.y,
          rot: body.rot,
          mirror: body.mirror,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.symbol.place");
      writeJSON(
        res,
        {
          ok: true,
          session: sid,
          board: rec.board,
          symbol: placed,
        },
        201
      );
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * DELETE /api/sch/symbol 或 POST /api/sch/symbol/delete — 按 id 或 symbol(+net) 删除。
   * SSE `sch.symbol.delete`。不删除 cache 里的符号定义。
   */
  async handleSchSymbolDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "DELETE" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("DELETE or POST only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const removed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return deleteSchSymbol(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          symbol:
            body.symbol ??
            body.sym ??
            body.name ??
            (u ? u.searchParams.get("symbol") || u.searchParams.get("sym") : undefined),
          net: body.net ?? (u ? u.searchParams.get("net") : undefined),
          kind: body.kind ?? body.type ?? (u ? u.searchParams.get("kind") : undefined),
        });
      });
      this.afterSchEdit(sid, "sch.symbol.delete");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...removed,
        count: removed.deleted.length,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/symbol/rotate — 按实例 id 旋转连接符号（rot 0–3，或 delta 档）。
   * Name 的页坐标绕放置点转动。SSE `sch.symbol.rotate`。
   */
  async handleSchSymbolRotate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const rotated = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return rotateSchSymbol(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          symbol:
            body.symbol ??
            body.sym ??
            body.name ??
            (u ? u.searchParams.get("symbol") || u.searchParams.get("sym") : undefined),
          net: body.net ?? (u ? u.searchParams.get("net") : undefined),
          kind: body.kind ?? body.type ?? (u ? u.searchParams.get("kind") : undefined),
          rot: body.rot,
          delta: body.delta,
        });
      });
      this.afterSchEdit(sid, "sch.symbol.rotate");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...rotated,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/symbol/move — 按实例 id 移动连接符号。SSE `sch.symbol.move`。
   */
  async handleSchSymbolMove(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const moved = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return moveSchSymbol(rec.board, {
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          x: body.x,
          y: body.y,
          dx: body.dx,
          dy: body.dy,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.symbol.move");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...moved,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET /api/sch/graphic — 列举纸面基础图元（线段/矩形/多段线/圆/圆弧/文字；mil，Y 向下）。
   */
  async handleSchGraphicsQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(
        forcedSession || url.searchParams.get("session") || ""
      ).trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(
        sid || null,
        pathParam || null
      );
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported for GET /api/sch/graphic");
      }
      const idRaw = url.searchParams.get("id");
      const graphics = listSchGraphics(board, {
        schematic: url.searchParams.get("schematic") || undefined,
        page: url.searchParams.get("page") || undefined,
        kind: url.searchParams.get("kind") || url.searchParams.get("type") || undefined,
        id: idRaw != null && idRaw !== "" ? Number(idRaw) : undefined,
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: graphics.length,
        graphics,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/graphic — 放置矩形/线段/多段线/圆/圆弧/文字。编辑后 SSE `sch.graphic.place`。
   */
  async handleSchGraphicPlace(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const placed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return placeSchGraphic(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: body.page as string | undefined,
          kind: body.kind ?? body.type,
          x1: body.x1,
          y1: body.y1,
          x2: body.x2,
          y2: body.y2,
          start: body.start,
          end: body.end,
          min: body.min,
          max: body.max,
          x: body.x,
          y: body.y,
          w: body.w ?? body.width,
          width: body.width,
          h: body.h ?? body.height,
          height: body.height,
          points: body.points,
          text: body.text,
          s: body.s,
          lw: body.lw ?? body.lineWidth,
          lineWidth: body.lineWidth,
          color: body.color,
          filled: body.filled,
          rot: body.rot,
          fontId: body.fontId ?? body.fid,
          fid: body.fid,
          tj: body.tj,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          snapToGrid: body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.graphic.place");
      writeJSON(
        res,
        {
          ok: true,
          session: sid,
          board: rec.board,
          ...placed,
        },
        201
      );
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST|PATCH /api/sch/graphic/update — 按 id 修改图元。SSE `sch.graphic.update`。
   */
  async handleSchGraphicUpdate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (
      req.method !== "POST" &&
      req.method !== "PATCH" &&
      req.method !== "PUT"
    ) {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST/PATCH/PUT only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const updated = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return updateSchGraphic(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          kind: body.kind ?? body.type,
          x1: body.x1,
          y1: body.y1,
          x2: body.x2,
          y2: body.y2,
          start: body.start,
          end: body.end,
          min: body.min,
          max: body.max,
          x: body.x,
          y: body.y,
          w: body.w ?? body.width,
          width: body.width,
          h: body.h ?? body.height,
          height: body.height,
          points: body.points,
          text: body.text,
          s: body.s,
          lw: body.lw ?? body.lineWidth,
          lineWidth: body.lineWidth,
          color: body.color,
          filled: body.filled,
          rot: body.rot,
          fontId: body.fontId ?? body.fid,
          fid: body.fid,
          tj: body.tj,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          snapToGrid: body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.graphic.update");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...updated,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * DELETE /api/sch/graphic 或 POST /api/sch/graphic/delete — 按 id/ids 删除。SSE `sch.graphic.delete`。
   */
  async handleSchGraphicDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "DELETE" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("DELETE or POST only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) {
        throw boardError(403, "editing requires writable .HQSch");
      }
      const removed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) {
          throw boardError(409, "editing session has changed");
        }
        return deleteSchGraphics(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page:
            (body.page as string | undefined) ||
            u?.searchParams.get("page") ||
            undefined,
          id:
            body.id != null
              ? body.id
              : u?.searchParams.get("id") ?? undefined,
          ids: body.ids,
        });
      });
      this.afterSchEdit(sid, "sch.graphic.delete");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...removed,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleSchPartAttrsQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(forcedSession || url.searchParams.get("session") || "").trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(sid || null, pathParam || null);
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported");
      }
      const rows = listSchPartAttrs(board, {
        schematic: url.searchParams.get("schematic") || undefined,
        page: url.searchParams.get("page") || undefined,
        id: url.searchParams.get("id") ?? undefined,
        ref: url.searchParams.get("ref") ?? undefined,
        key: url.searchParams.get("key") ?? undefined,
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: rows.length,
        parts: rows,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleSchPartAttrAdd(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    return this.runSchPartAttrMutation(req, res, u, forcedSession, "add", "sch.part.attr.add");
  }

  async handleSchPartAttrUpdate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    return this.runSchPartAttrMutation(req, res, u, forcedSession, "update", "sch.part.attr.update");
  }

  async handleSchPartAttrDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    return this.runSchPartAttrMutation(req, res, u, forcedSession, "delete", "sch.part.attr.delete");
  }

  private async runSchPartAttrMutation(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u: URL | null | undefined,
    forcedSession: string | undefined,
    mode: "add" | "update" | "delete",
    sse: string
  ) {
    if (req.method !== "POST" && req.method !== "DELETE") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST or DELETE only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") throw boardError(400, "session must be a string");
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) throw boardError(403, "editing requires writable .HQSch");
      const input = {
        schematic: (body.schematic ?? body.sch) as string | undefined,
        page: (body.page as string | undefined) || u?.searchParams.get("page") || undefined,
        id: body.id ?? (u ? u.searchParams.get("id") : undefined),
        ref: body.ref ?? (u ? u.searchParams.get("ref") : undefined),
        key: body.key,
        keys: body.keys,
        value: body.value,
        x: body.x,
        y: body.y,
        at: body.at,
        dt: body.dt,
        tj: body.tj,
        fid: body.fid,
      };
      const result = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) throw boardError(409, "editing session has changed");
        if (mode === "add") return addSchPartAttr(rec.board, input);
        if (mode === "update") return updateSchPartAttr(rec.board, input);
        return deleteSchPartAttr(rec.board, input);
      });
      this.afterSchEdit(sid, sse);
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...(mode === "delete" ? result : { part: result }),
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleSchSymbolAttrsQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(forcedSession || url.searchParams.get("session") || "").trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(sid || null, pathParam || null);
      if (!isHqschPath(board)) throw boardError(400, "only .HQSch supported");
      const rows = listSchSymbolAttrs(board, {
        schematic: url.searchParams.get("schematic") || undefined,
        page: url.searchParams.get("page") || undefined,
        kind: url.searchParams.get("kind") ?? undefined,
        id: url.searchParams.get("id") ?? undefined,
        key: url.searchParams.get("key") ?? undefined,
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: rows.length,
        symbols: rows,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  async handleSchSymbolAttrAdd(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    return this.runSchSymbolAttrMutation(req, res, u, forcedSession, "add", "sch.symbol.attr.add");
  }

  async handleSchSymbolAttrUpdate(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    return this.runSchSymbolAttrMutation(req, res, u, forcedSession, "update", "sch.symbol.attr.update");
  }

  async handleSchSymbolAttrDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    return this.runSchSymbolAttrMutation(req, res, u, forcedSession, "delete", "sch.symbol.attr.delete");
  }

  private async runSchSymbolAttrMutation(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u: URL | null | undefined,
    forcedSession: string | undefined,
    mode: "add" | "update" | "delete",
    sse: string
  ) {
    if (req.method !== "POST" && req.method !== "DELETE") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST or DELETE only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") throw boardError(400, "session must be a string");
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) throw boardError(403, "editing requires writable .HQSch");
      const input = {
        schematic: (body.schematic ?? body.sch) as string | undefined,
        page: (body.page as string | undefined) || u?.searchParams.get("page") || undefined,
        kind: body.kind ?? body.type,
        id: body.id ?? (u ? u.searchParams.get("id") : undefined),
        key: body.key,
        keys: body.keys,
        value: body.value,
        x: body.x,
        y: body.y,
        at: body.at,
        dt: body.dt,
        tj: body.tj,
        fid: body.fid,
      };
      const result = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) throw boardError(409, "editing session has changed");
        if (mode === "add") return addSchSymbolAttr(rec.board, input);
        if (mode === "update") return updateSchSymbolAttr(rec.board, input);
        return deleteSchSymbolAttr(rec.board, input);
      });
      this.afterSchEdit(sid, sse);
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...(mode === "delete" ? result : { symbol: result }),
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * GET /api/sch/block — 列举纸面层次块（mil，Y 向下，x/y 为左上角）。
   */
  async handleSchBlocksQuery(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    try {
      const url = u || new URL(req.url || "/", "http://127.0.0.1");
      const sid = String(forcedSession || url.searchParams.get("session") || "").trim();
      const pathParam = String(url.searchParams.get("path") || "").trim();
      const { board, session } = this.resolveReadableBoard(sid || null, pathParam || null);
      if (!isHqschPath(board)) {
        throw boardError(400, "only .HQSch supported for GET /api/sch/block");
      }
      const blocks = listSchBlocks(board, {
        schematic: url.searchParams.get("schematic") || undefined,
        page: url.searchParams.get("page") || undefined,
        ref: url.searchParams.get("ref") || url.searchParams.get("name") || undefined,
        cview: url.searchParams.get("cview") || undefined,
      });
      writeJSON(res, {
        ok: true,
        board,
        session: session?.id || sid || undefined,
        count: blocks.length,
        blocks,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/block — 新建层次块。编辑后 SSE `sch.block.place`。
   */
  async handleSchBlockPlace(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") throw boardError(400, "session must be a string");
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) throw boardError(403, "editing requires writable .HQSch");
      const placed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) throw boardError(409, "editing session has changed");
        return placeSchBlock(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: body.page as string | undefined,
          ref: body.ref ?? body.name,
          cview: body.cview ?? body.schematicName,
          value: body.value,
          x: body.x,
          y: body.y,
          w: body.w ?? body.width,
          h: body.h ?? body.height,
          pins: body.pins,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.block.place");
      writeJSON(res, { ok: true, session: sid, board: rec.board, block: placed }, 201);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * DELETE /api/sch/block 或 POST /api/sch/block/delete。SSE `sch.block.delete`。
   * 只给 id 时在全部页面中查找。
   */
  async handleSchBlockDelete(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "DELETE" && req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("DELETE or POST only");
      return;
    }
    try {
      let rawBody: unknown = {};
      try {
        rawBody = await readJSON(req);
      } catch {
        rawBody = {};
      }
      const body =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") throw boardError(400, "session must be a string");
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) throw boardError(403, "editing requires writable .HQSch");
      const removed = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) throw boardError(409, "editing session has changed");
        return deleteSchBlock(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: (body.page as string | undefined) || u?.searchParams.get("page") || undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          ref: body.ref ?? body.name ?? (u ? u.searchParams.get("ref") : undefined),
          cview: body.cview ?? (u ? u.searchParams.get("cview") : undefined),
        });
      });
      this.afterSchEdit(sid, "sch.block.delete");
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        ...removed,
        count: removed.deleted.length,
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/block/move — 移动层次块。x/y 为左上角，或 dx/dy。SSE `sch.block.move`。
   */
  async handleSchBlockMove(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") throw boardError(400, "session must be a string");
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (!isHqschPath(rec.board)) throw boardError(403, "editing requires writable .HQSch");
      const moved = await withBoardFileLock(rec.board, () => {
        if (this.sessions?.get(sid) !== rec) throw boardError(409, "editing session has changed");
        return moveSchBlock(rec.board, {
          schematic: (body.schematic ?? body.sch) as string | undefined,
          page: (body.page as string | undefined) || u?.searchParams.get("page") || undefined,
          id: body.id ?? (u ? u.searchParams.get("id") : undefined),
          ref: body.ref ?? body.name ?? (u ? u.searchParams.get("ref") : undefined),
          cview: body.cview ?? (u ? u.searchParams.get("cview") : undefined),
          x: body.x,
          y: body.y,
          dx: body.dx,
          dy: body.dy,
          snap_to_grid: body.snap_to_grid ?? body.snapToGrid,
          grid: body.grid,
        });
      });
      this.afterSchEdit(sid, "sch.block.move");
      writeJSON(res, { ok: true, session: sid, board: rec.board, ...moved });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST 增加走线（及可选过孔）。body: {session?, points|x1,y1,x2,y2, width?, layer?, net?, netId?, vias?}（mm）
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL|null} u
   * @param {string} [forcedSession]
   */
  async handlePcbTrack(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    try {
      let rawBody: unknown;
      try {
        rawBody = await readJSON(req);
      } catch {
        throw boardError(400, "bad json");
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        throw boardError(400, "request body must be a JSON object");
      }
      const body = rawBody as Record<string, unknown>;
      const rawSid =
        forcedSession ||
        (body.session !== undefined
          ? body.session
          : body.sessionId !== undefined
            ? body.sessionId
            : (u && u.searchParams.get("session")) || "");
      if (typeof rawSid !== "string") {
        throw boardError(400, "session must be a string");
      }
      const sid = rawSid.trim();
      const rec = this.requireEditableSession(sid);
      if (path.extname(rec.board).toLowerCase() !== ".hqpcbx") {
        throw boardError(403, "editing requires writable .hqpcbx");
      }
      const payload: Record<string, unknown> = {
        width: body.width,
        layer: body.layer,
        vias: body.vias,
        net: body.net,
        netId: body.netId,
        points: body.points,
        x1: body.x1,
        y1: body.y1,
        x2: body.x2,
        y2: body.y2,
      };
      const track = await this.applyBoardEdit(
        rec, "track.add", board => appendTrackAndVias(board, payload),
      );
      writeJSON(res, { ok: true, session: sid, board: rec.board, track }, 201);
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST /api/sch/save — 保存 / 另存 .HQSch。
   * 保存内存中的整份原理图，另存成功后切换会话路径。
   * body: {session, path?, exportOnly?, returnText?}
   */
  async handleSchSave(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await readJSON(req);
      body =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
    } catch (_) {
      body = {};
    }
    try {
      const sid = String(
        forcedSession ||
          (body && (body.session || body.sessionId)) ||
          (u && u.searchParams.get("session")) ||
          ""
      ).trim();
      const rec = this.requireEditableSession(sid);
      if (path.extname(rec.board).toLowerCase() !== ".hqsch") {
        throw boardError(403, "sch save requires a writable .HQSch");
      }
      const dest = String((body && (body.path || body.dest || body.to)) || "").trim();
      const source = rec.board;
      const doc = rec.sch;
      if (!doc) throw boardError(409, "schematic session no longer active");
      if (body.exportOnly === true) {
        writeJSON(res, {
          ok: true,
          session: sid,
          board: source,
          text: doc.text,
        });
        return;
      }
      const sameTarget = !dest || path.resolve(dest) === path.resolve(source);
      if (sameTarget && isBoardReadonly(source)) {
        writeJSON(
          res,
          {
            ok: false,
            readonly: true,
            message: readonlySchSaveMessage(source),
            suggestedName: saveAsSchFileName(source),
            text: doc.text,
          },
          403
        );
        return;
      }
      if (!sameTarget) {
        validateOutputPath(path.resolve(dest), [".hqsch"]);
      }
      const saved = await withBoardFileLock(source, () => {
        if (this.sessions?.get(sid) !== rec || rec.board !== source) {
          throw boardError(409, "saving session has changed");
        }
        const resSave = saveHqschFile(source, dest || source, doc.text);
        doc.markSaved();
        if (dest && path.resolve(dest) !== path.resolve(rec.board)) {
          rec.board = path.resolve(dest);
        }
        this.afterSchEdit(sid, "sch.save");
        return resSave;
      });
      writeJSON(res, {
        ok: true,
        session: sid,
        board: rec.board,
        saved,
        ...(body.returnText === true
          ? { text: doc.text }
          : {}),
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST 保存工程。body: {session?, path?}（path 可选另存）
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL|null} u
   * @param {string} [forcedSession]
   */
  async handlePcbSave(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
    forcedSession?: string
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await readJSON(req);
      body =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
    } catch (_) {
      body = {};
    }
    try {
      const saveBody = { ...body };
      for (const key of ["session", "sessionId", "directory", "dir", "name", "fileName", "filename", "path", "dest", "to"]) {
        if (String(saveBody[key] ?? "").trim() === "string") delete saveBody[key];
      }
      let sid = String(
        forcedSession ||
          saveBody.session ||
          saveBody.sessionId ||
          (u && u.searchParams.get("session")) ||
          ""
      ).trim();
      if (sid === "string") sid = "";
      if (!forcedSession && sid && this.sessions && !this.sessions.get(sid)) {
        const hasDestination = ["directory", "dir", "name", "fileName", "filename", "path", "dest", "to"]
          .some((key) => String(saveBody[key] ?? "").trim());
        if (hasDestination) sid = "";
      }
      if (!sid) sid = this.sessions?.currentId || "";
      if (!sid) throw boardError(400, "没有打开的工程，不能保存。");
      const rec = this.requireEditableSession(sid);
      const source = rec.board;
      const dest = resolveProjectSavePath(source, saveBody);
      if (body.exportOnly === true) {
        const draft = this.sessions?.documents.get(source);
        writeJSON(res, {
          ok: true,
          session: sid,
          board: source,
          text: draft?.database.exportText() ?? fs.readFileSync(source, "utf8"),
        });
        return;
      }
      const sameTarget = !dest || path.resolve(dest) === path.resolve(source);
      if (sameTarget && isBoardReadonly(source)) {
        const draft = this.sessions?.documents.get(source);
        writeJSON(res, {
          ok: false,
          readonly: true,
          message: readonlySaveMessage(source),
          suggestedName: saveAsFileName(source),
          text: draft?.database.exportText() ?? fs.readFileSync(source, "utf8"),
        }, 403);
        return;
      }
      const saved = await withBoardFileLock(source, () => {
        if (this.sessions?.get(sid) !== rec || rec.board !== source)
          throw boardError(409, "saving session has changed");
        const target = dest || source;
        fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
        const resSave = this.sessions.documents.save(source, target);
        if (path.resolve(target) !== path.resolve(rec.board)) {
          // 另存后切会话板路径
          rec.board = path.resolve(target);
          this.sessions.releaseBoard(source);
        }
        this.afterBoardEdit(sid, "board.save");
        return resSave;
      });
      const savedName = path.basename(saved.path);
      writeJSON(res, {
        ok: true,
        message: (path.resolve(saved.path) === path.resolve(source) ? "已保存 " : "已另存为 ") + savedName,
        session: sid,
        board: rec.board,
        path: saved.path,
        directory: path.dirname(saved.path),
        name: savedName,
        saved,
        ...(body.returnText === true ? { text: fs.readFileSync(saved.path, "utf8") } : {}),
      });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  private async handleLibraryCategories(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
  ) {
    if (req.method !== "GET") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      const categories = await getXinlingCategories();
      writeJSON(res, { ok: true, count: categories.length, categories });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  private async handleLibrarySearch(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        const raw = await readJSON(req);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          body = raw as Record<string, unknown>;
        }
      }
      const url = u ?? new URL(req.url || "/", "http://127.0.0.1");
      const desc =
        typeof body.desc === "string" ? body.desc : url.searchParams.get("desc") || "";
      const cateIdRaw = body.cateId ?? url.searchParams.get("cateId");
      const pageNumRaw = body.pageNum ?? url.searchParams.get("pageNum");
      const pageSizeRaw = body.pageSize ?? url.searchParams.get("pageSize");
      const cateId = cateIdRaw != null && cateIdRaw !== "" ? Number(cateIdRaw) : undefined;
      const pageNum = pageNumRaw != null && pageNumRaw !== "" ? Number(pageNumRaw) : undefined;
      const pageSize =
        pageSizeRaw != null && pageSizeRaw !== "" ? Number(pageSizeRaw) : undefined;
      const mfgList = Array.isArray(body.mfgList)
        ? body.mfgList.filter((m): m is string => typeof m === "string")
        : undefined;
      const result = await searchXinlingParts({
        desc,
        ...(Number.isInteger(cateId) ? { cateId } : {}),
        ...(Number.isInteger(pageNum) ? { pageNum } : {}),
        ...(Number.isInteger(pageSize) ? { pageSize } : {}),
        ...(mfgList ? { mfgList } : {}),
      });
      writeJSON(res, { ok: true, ...result });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  private async handleLibraryDetail(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null,
  ) {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJSON(res, { ok: false, error: "method not allowed" }, 405);
      return;
    }
    try {
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        const raw = await readJSON(req);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          body = raw as Record<string, unknown>;
        }
      }
      const url = u ?? new URL(req.url || "/", "http://127.0.0.1");
      const pick = (k: string) =>
        typeof body[k] === "string" ? (body[k] as string) : url.searchParams.get(k) || undefined;
      const part = await getXinlingPartDetail({
        strHtml: pick("strHtml"),
        manufacturer_id: pick("manufacturer_id") ?? pick("manufacturerId"),
        mpn: pick("mpn"),
        mfgMpnCode: pick("mfgMpnCode"),
      });
      writeJSON(res, { ok: true, part });
    } catch (error) {
      this.writeBoardError(res, error);
    }
  }

  /**
   * POST/GET 导出 Gerber zip（circuit-json 中介；无对话框）。
   * query/body: session= 或 path=
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL|null} u
   */
  async handlePcbGerber(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null
  ) {
    if (req.method !== "POST" && req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/POST only");
      return;
    }
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        const raw = await readJSON(req);
        body =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
      } catch (_) {
        body = {};
      }
    }
    let abs: string;
    let sessionId = "";
    try {
      const session =
        String(
          (body && (body.session || body.sessionId)) ||
            (u && u.searchParams.get("session")) ||
            ""
        ).trim();
      const boardPath = String(
        (body && (body.path || body.board)) ||
          (u && u.searchParams.get("path")) ||
          ""
      ).trim();
      if (this.sessions) {
        const resolved = this.sessions.resolveBoard({
          session,
          path: boardPath,
        });
        abs = resolved.board;
        sessionId = resolved.session ? resolved.session.id : "";
      } else {
        if (!boardPath) throw new Error("missing path= or session=");
        abs = path.resolve(boardPath);
        validateBoardPath(abs);
      }
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && (e as Error).message ? (e as Error).message : e) },
        400
      );
      return;
    }

    let outPath = "";
    try {
      outPath = pickOutputPath(body, u, [".zip"]);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(
            e && (e as Error).message ? (e as Error).message : e
          ),
        },
        400
      );
      return;
    }

    try {
      // vendor=kicad|altium|allegro|auto；缺省 auto（按工程推断；无工程时回落 kicad）。
      const vendorRaw = String(
        (body && (body.vendor || body.exportVendor || body.gerberVendor)) ||
          (u && (u.searchParams.get("vendor") || u.searchParams.get("exportVendor"))) ||
          "auto",
      ).trim();
      if (body?.orderPackage === "preview" || body?.orderPackage === "open") {
        if (!sessionId || outPath) throw new Error("下单只支持当前板会话");
        const project = this.sessionDraft(sessionId)?.database.project(abs) ?? loadProject(abs);
        writeJSON(res, { ok: true, ...pcbOrderPackage(project, body.orderPackage === "open") });
        return;
      }
      const gerberOpts = { vendor: vendorRaw || "auto" };
      const result = await exportGerberZip(
        abs,
        this.sessionDraft(sessionId)?.database.project(abs),
        gerberOpts,
      );
      if (outPath) {
        writeFileAtomic(outPath, result.zip);
        writeJSON(res, {
          ok: true,
          path: outPath,
          bytes: result.zip.length,
          fileCount: result.fileCount,
          fileNames: result.fileNames,
          vendor: result.vendor,
          board: abs,
          session: sessionId || undefined,
        });
        return;
      }
      const base = path.basename(abs, path.extname(abs)) || "board";
      const headers: Record<string, string> = {
        "Content-Type": "application/zip",
        "Content-Disposition":
          'attachment; filename="' + base + '.gerbers.zip"',
        "Content-Length": String(result.zip.length),
        "Cache-Control": "no-store",
        "X-PCB-Path": abs,
        "X-PCB-Gerber-Files": String(result.fileCount),
        "X-PCB-Gerber-Vendor": String(result.vendor || "kicad"),
      };
      if (sessionId) headers["X-PCB-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(result.zip);
    } catch (e) {
      writeJSON(
        res,
        { ok: false, error: String(e && (e as Error).message ? (e as Error).message : e) },
        500
      );
    }
  }

  /**
   * POST/GET 导出 PNG（区域/DPI/单层或多层 zIndex）。
   * query/body: session= 或 path=；out=；scale(默认10) / dpi / region / layers …
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL|null} u
   */
  async handlePcbPng(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null
  ) {
    if (req.method !== "POST" && req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/POST only");
      return;
    }
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        const raw = await readJSON(req);
        body =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
      } catch (_) {
        body = {};
      }
    }
    let abs: string;
    let sessionId = "";
    try {
      const session = String(
        (body && (body.session || body.sessionId)) ||
          (u && u.searchParams.get("session")) ||
          ""
      ).trim();
      const boardPath = String(
        (body && (body.path || body.board)) ||
          (u && u.searchParams.get("path")) ||
          ""
      ).trim();
      if (this.sessions) {
        const resolved = this.sessions.resolveBoard({
          session,
          path: boardPath,
        });
        abs = resolved.board;
        sessionId = resolved.session ? resolved.session.id : "";
      } else {
        if (!boardPath) throw new Error("missing path= or session=");
        abs = path.resolve(boardPath);
        validateBoardPath(abs);
      }
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(
            e && (e as Error).message ? (e as Error).message : e
          ),
        },
        400
      );
      return;
    }

    const q = u ? u.searchParams : null;
    const num = (key: string, fallback?: number): number | undefined => {
      const fromBody = body[key];
      if (typeof fromBody === "number" && Number.isFinite(fromBody)) return fromBody;
      if (typeof fromBody === "string" && fromBody.trim() !== "") {
        const n = Number(fromBody);
        if (Number.isFinite(n)) return n;
      }
      if (q && q.has(key)) {
        const n = Number(q.get(key));
        if (Number.isFinite(n)) return n;
      }
      return fallback;
    };
    const str = (key: string, fallback?: string): string | undefined => {
      const fromBody = body[key];
      if (typeof fromBody === "string" && fromBody.trim() !== "") return fromBody;
      if (q && q.has(key)) {
        const v = q.get(key);
        if (v != null && v !== "") return v;
      }
      return fallback;
    };

    const opts: PngExportOpts = {};
    const scale = num("scale");
    if (scale != null) opts.scale = scale;
    const dpi = num("dpi");
    if (dpi != null) opts.dpi = dpi;
    const width = num("width");
    if (width != null) opts.width = width;
    const height = num("height");
    if (height != null) opts.height = height;
    const padding = num("padding");
    if (padding != null) opts.padding = padding;
    const background = str("background");
    if (background) opts.background = background;

    // region: body.region 对象，或 query regionMinX… / regionX…
    if (body.region && typeof body.region === "object" && !Array.isArray(body.region)) {
      opts.region = body.region as PngExportOpts["region"];
    } else if (q) {
      if (q.has("regionMinX")) {
        opts.region = {
          minX: Number(q.get("regionMinX")),
          minY: Number(q.get("regionMinY")),
          maxX: Number(q.get("regionMaxX")),
          maxY: Number(q.get("regionMaxY")),
        };
      } else if (q.has("regionX")) {
        opts.region = {
          x: Number(q.get("regionX")),
          y: Number(q.get("regionY")),
          width: Number(q.get("regionWidth")),
          height: Number(q.get("regionHeight")),
        };
      }
    }

    if (Array.isArray(body.layers)) {
      opts.layers = body.layers as PngExportOpts["layers"];
    } else if (typeof body.layer === "string" && body.layer.trim()) {
      opts.layers = [body.layer.trim()];
    } else if (q && q.has("layer")) {
      opts.layers = [String(q.get("layer"))];
    } else if (q && q.has("layers")) {
      // query layers=Conductor1,Silkscreen Top → 纯层名列表
      opts.layers = String(q.get("layers"))
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }

    let outPath = "";
    try {
      outPath = pickOutputPath(body, u, [".png"]);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(
            e && (e as Error).message ? (e as Error).message : e
          ),
        },
        400
      );
      return;
    }

    try {
      const result = exportProjectPng(abs, opts, this.sessionDraft(sessionId)?.database.project(abs));
      if (outPath) {
        writeFileAtomic(outPath, result.png);
        writeJSON(res, {
          ok: true,
          path: outPath,
          bytes: result.png.length,
          layers: result.layers,
          layerCount: result.layerCount,
          board: abs,
          session: sessionId || undefined,
        });
        return;
      }
      const base = path.basename(abs, path.extname(abs)) || "board";
      const headers: Record<string, string> = {
        "Content-Type": "image/png",
        "Content-Disposition": 'attachment; filename="' + base + '.png"',
        "Content-Length": String(result.png.length),
        "Cache-Control": "no-store",
        "X-PCB-Path": abs,
        "X-PCB-Png-Layers": result.layers.join(","),
        "X-PCB-Png-Layer-Count": String(result.layerCount),
      };
      if (sessionId) headers["X-PCB-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(result.png);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(
            e && (e as Error).message ? (e as Error).message : e
          ),
        },
        500
      );
    }
  }

  /**
   * HQSch 按页导出 PNG。
   * GET|POST /api/sch/png（别名 /api/sch/export/png）
   * body/query：session|path、page|pageIndex|pageName、scale、width、height、padding、
   * background、theme、grid、region、out
   */
  async handleSchPng(
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    u?: URL | null
  ) {
    if (req.method !== "POST" && req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/POST only");
      return;
    }
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        const raw = await readJSON(req);
        body =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
      } catch (_) {
        body = {};
      }
    }
    let abs: string;
    let sessionId = "";
    try {
      const session = String(
        (body && (body.session || body.sessionId)) ||
          (u && u.searchParams.get("session")) ||
          ""
      ).trim();
      const boardPath = String(
        (body && (body.path || body.board || body.sch)) ||
          (u && (u.searchParams.get("path") || u.searchParams.get("board"))) ||
          ""
      ).trim();
      if (this.sessions) {
        const resolved = this.sessions.resolveBoard({
          session,
          path: boardPath,
        });
        abs = resolved.board;
        sessionId = resolved.session ? resolved.session.id : "";
      } else {
        if (!boardPath) throw new Error("missing path= or session=");
        abs = path.resolve(boardPath);
        validateBoardPath(abs);
      }
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(
            e && (e as Error).message ? (e as Error).message : e
          ),
        },
        400
      );
      return;
    }
    if (!isHqschPath(abs)) {
      writeJSON(
        res,
        { ok: false, error: "only .hqsch supported on /api/sch/png" },
        400
      );
      return;
    }

    const q = u ? u.searchParams : null;
    const num = (key: string, fallback?: number): number | undefined => {
      const fromBody = body[key];
      if (typeof fromBody === "number" && Number.isFinite(fromBody)) return fromBody;
      if (typeof fromBody === "string" && fromBody.trim() !== "") {
        const n = Number(fromBody);
        if (Number.isFinite(n)) return n;
      }
      if (q && q.has(key)) {
        const n = Number(q.get(key));
        if (Number.isFinite(n)) return n;
      }
      return fallback;
    };
    const str = (key: string, fallback?: string): string | undefined => {
      const fromBody = body[key];
      if (typeof fromBody === "string" && fromBody.trim() !== "") return fromBody;
      if (typeof fromBody === "number" && Number.isFinite(fromBody)) {
        return String(fromBody);
      }
      if (q && q.has(key)) {
        const v = q.get(key);
        if (v != null && v !== "") return v;
      }
      return fallback;
    };
    const bool = (key: string): boolean | undefined => {
      const fromBody = body[key];
      if (typeof fromBody === "boolean") return fromBody;
      if (typeof fromBody === "number") return fromBody !== 0;
      if (typeof fromBody === "string") {
        const v = fromBody.trim().toLowerCase();
        if (v === "1" || v === "true" || v === "yes") return true;
        if (v === "0" || v === "false" || v === "no") return false;
      }
      if (q && q.has(key)) {
        const v = String(q.get(key) || "")
          .trim()
          .toLowerCase();
        if (v === "1" || v === "true" || v === "yes") return true;
        if (v === "0" || v === "false" || v === "no") return false;
      }
      return undefined;
    };

    const opts: SchPngExportOpts = {};
    const themeRaw = str("theme");
    if (themeRaw) {
      opts.theme =
        themeRaw.toLowerCase() === "dark" || themeRaw === "1" ? "dark" : "light";
    }
    const scale = num("scale");
    if (scale != null) opts.scale = scale;
    const width = num("width");
    if (width != null) opts.width = width;
    const height = num("height");
    if (height != null) opts.height = height;
    const padding = num("padding");
    if (padding != null) opts.padding = padding;
    const background = str("background");
    if (background) opts.background = background;
    const grid = bool("grid");
    if (grid != null) opts.grid = grid;

    const pageIndex = num("pageIndex");
    if (pageIndex != null) opts.pageIndex = pageIndex | 0;
    const pageName = str("pageName") || str("name");
    if (pageName) opts.pageName = pageName;
    if (body.page != null && body.page !== "") {
      opts.page =
        typeof body.page === "number" ? body.page : String(body.page);
    } else if (q && q.has("page")) {
      const raw = String(q.get("page") || "");
      opts.page = /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw;
    }

    if (body.region && typeof body.region === "object" && !Array.isArray(body.region)) {
      opts.region = body.region as SchPngExportOpts["region"];
    } else if (q) {
      if (q.has("regionMinX")) {
        opts.region = {
          minX: Number(q.get("regionMinX")),
          minY: Number(q.get("regionMinY")),
          maxX: Number(q.get("regionMaxX")),
          maxY: Number(q.get("regionMaxY")),
        };
      } else if (q.has("regionX")) {
        opts.region = {
          x: Number(q.get("regionX")),
          y: Number(q.get("regionY")),
          width: Number(q.get("regionWidth")),
          height: Number(q.get("regionHeight")),
        };
      }
    }

    let outPath = "";
    try {
      outPath = pickOutputPath(body, u, [".png"]);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(
            e && (e as Error).message ? (e as Error).message : e
          ),
        },
        400
      );
      return;
    }

    try {
      const result = exportSchPagePng(abs, opts);
      if (outPath) {
        writeFileAtomic(outPath, result.png);
        writeJSON(res, {
          ok: true,
          path: outPath,
          bytes: result.png.length,
          pageIndex: result.pageIndex,
          pageTitle: result.pageTitle,
          width: result.width,
          height: result.height,
          theme: result.theme,
          board: abs,
          session: sessionId || undefined,
        });
        return;
      }
      const safeTitle = String(result.pageTitle || "page")
        .replace(/[^\w.\-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 80);
      const base =
        (path.basename(abs, path.extname(abs)) || "sch") +
        "_" +
        (safeTitle || "p" + result.pageIndex);
      const headers: Record<string, string> = {
        "Content-Type": "image/png",
        "Content-Disposition": 'attachment; filename="' + base + '.png"',
        "Content-Length": String(result.png.length),
        "Cache-Control": "no-store",
        "X-SCH-Path": abs,
        "X-SCH-Page-Index": String(result.pageIndex),
        "X-SCH-Page-Title": result.pageTitle,
        "X-SCH-Theme": result.theme,
        "X-SCH-Png-Width": String(result.width),
        "X-SCH-Png-Height": String(result.height),
      };
      if (sessionId) headers["X-SCH-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(result.png);
    } catch (e) {
      const msg = String(
        e && (e as Error).message ? (e as Error).message : e
      );
      const code = /not found|out of range|empty pages/i.test(msg) ? 400 : 500;
      writeJSON(res, { ok: false, error: msg }, code);
    }
  }

  /**
   * 导出单一自包含 HTML：PCB / Sch。
   * 路径：POST /api/session/{id}/export/html | /api/pcb/html | /api/sch/html | /api/export/html
   * body/query：session|path、out、theme、lang
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL|null} u
   * @param {string} routePath
   * @param {string} [forcedSessionId]
   */
  async handleExportHtml(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    u: URL | null,
    routePath: string,
    forcedSessionId?: string
  ) {
    if (req.method !== "POST" && req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST or GET");
      return;
    }
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        body = (await readJSON(req)) as Record<string, unknown>;
      } catch (e) {
        writeJSON(
          res,
          {
            ok: false,
            error: String(e && (e as Error).message ? (e as Error).message : e),
          },
          400
        );
        return;
      }
    }
    const sessionParam =
      forcedSessionId ||
      String(
        (body && body.session) ||
          (u && u.searchParams.get("session")) ||
          ""
      ).trim();
    const pathParam = String(
      (body && (body.path || body.board)) ||
        (u && (u.searchParams.get("path") || u.searchParams.get("board"))) ||
        ""
    ).trim();

    let abs = "";
    let sessionId = "";
    try {
      const resolved = this.resolveReadableBoard(sessionParam || null, pathParam || null);
      abs = resolved.board;
      sessionId = resolved.session ? resolved.session.id : "";
    } catch (e) {
      const err = e as { status?: number; message?: string };
      writeJSON(
        res,
        { ok: false, error: String(err.message || e) },
        err.status || 400
      );
      return;
    }

    const route = String(routePath || "");
    const wantSch =
      route.includes("/sch/") ||
      isHqschPath(abs) ||
      docKindOf(abs) === "sch";
    if (route.includes("/pcb/") && wantSch) {
      writeJSON(res, { ok: false, error: "use /api/sch/html for .hqsch" }, 400);
      return;
    }
    if (route.includes("/sch/") && !wantSch) {
      writeJSON(res, { ok: false, error: "use /api/pcb/html for board files" }, 400);
      return;
    }

    const themeRaw = String(
      (body && body.theme) || (u && u.searchParams.get("theme")) || "light"
    )
      .trim()
      .toLowerCase();
    const theme: "light" | "dark" =
      themeRaw === "dark" || themeRaw === "1" ? "dark" : "light";
    const langRaw = String(
      (body && body.lang) || (u && u.searchParams.get("lang")) || "zh"
    )
      .trim()
      .toLowerCase();
    const lang: "zh" | "en" =
      langRaw === "en" || langRaw === "en-us" ? "en" : "zh";

    let outPath = "";
    try {
      outPath = pickOutputPath(body, u || undefined, [".html", ".htm"]);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(e && (e as Error).message ? (e as Error).message : e),
        },
        400
      );
      return;
    }

    try {
      let sceneGz: Buffer;
      let schSceneGzByTheme: { light: Buffer; dark: Buffer } | undefined;
      if (wantSch) {
        let st = fs.statSync(abs);
        const lightGz = this.schScene.getOrBuild(abs, st.mtimeMs, "light");
        const darkGz = this.schScene.getOrBuild(abs, st.mtimeMs, "dark");
        schSceneGzByTheme = { light: lightGz, dark: darkGz };
        sceneGz = theme === "dark" ? darkGz : lightGz;
      } else {
        const draft = this.sessionDraft(sessionId);
        const cacheVersion = this.sceneVersion(abs, draft);
        sceneGz = this.scene.getOrExtract(abs, cacheVersion, draft?.database.project(abs));
      }
      if (!this.schviewRoot && wantSch) {
        throw new Error("schview missing; ensure lite/schview exists");
      }
      const packed = packSingleHtml(abs, sceneGz, {
        theme,
        lang,
        pcbAssetsRoot: this.assets,
        schviewRoot: this.schviewRoot || path.join(this.assets, "..", "schview"),
        pluginsRoot: this.plugins,
        title: path.basename(abs, path.extname(abs)),
        schSceneGzByTheme,
      });
      if (outPath) {
        writeFileAtomic(outPath, packed.html);
        writeJSON(res, {
          ok: true,
          path: outPath,
          bytes: packed.bytes,
          kind: packed.kind,
          title: packed.title,
          board: abs,
          session: sessionId || undefined,
        });
        return;
      }
      const base = path.basename(abs, path.extname(abs)) || packed.kind;
      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition":
          'attachment; filename="' + base + "." + packed.kind + '.html"',
        "Content-Length": String(packed.bytes),
        "Cache-Control": "no-store",
        "X-PCB-Path": abs,
        "X-HTML-Kind": packed.kind,
      };
      if (sessionId) headers["X-PCB-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(packed.html);
    } catch (e) {
      writeJSON(
        res,
        {
          ok: false,
          error: String(e && (e as Error).message ? (e as Error).message : e),
        },
        500
      );
    }
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleScene(req, res, u) {
    let abs;
    let sessionId = "";
    try {
      const resolved = this.sessions
        ? this.sessions.resolveBoard({
            session: u.searchParams.get("session") || "",
            path: u.searchParams.get("path") || "",
          })
        : {
            session: null,
            board: (() => {
              const board = String(u.searchParams.get("path") || "").trim();
              if (!board) throw new Error("missing path=");
              const p = path.resolve(board);
              validateBoardPath(p);
              return p;
            })(),
          };
      abs = resolved.board;
      sessionId = resolved.session ? resolved.session.id : "";
    } catch (e) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    if (isHqschPath(abs) || docKindOf(abs) === "sch") {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("use /api/sch/scene for .hqsch");
      return;
    }
    const draft = this.sessionDraft(sessionId);
    let cacheVersion: string;
    try {
      cacheVersion = this.sceneVersion(abs, draft);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    try {
      const payload = this.scene.getOrExtract(abs, cacheVersion, draft?.database.project(abs));
      const headers = {
        "Content-Type": "application/x-ndjson",
        "Content-Encoding": "gzip",
        "Cache-Control": "no-store",
        "X-PCB-Path": abs,
        "X-PCB-Revision": cacheVersion,
        "Content-Length": payload.length,
      };
      if (sessionId) headers["X-PCB-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(payload);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const code = /not found/i.test(msg) ? 404 : 500;
      res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(msg);
    }
  }

  /**
   * HQSch SchPageDto scene（gzip JSON，fmt=sch-dto-1）。
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleSchScene(req, res, u) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    let abs;
    let sessionId = "";
    try {
      const resolved = this.sessions
        ? this.sessions.resolveBoard({
            session: u.searchParams.get("session") || "",
            path: u.searchParams.get("path") || "",
          })
        : {
            session: null,
            board: (() => {
              const board = String(u.searchParams.get("path") || "").trim();
              if (!board) throw new Error("missing path=");
              const p = path.resolve(board);
              validateBoardPath(p);
              return p;
            })(),
          };
      abs = resolved.board;
      sessionId = resolved.session ? resolved.session.id : "";
    } catch (e) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    if (!isHqschPath(abs)) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("only .hqsch supported on /api/sch/scene");
      return;
    }
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    const themeRaw = String(u.searchParams.get("theme") || "light")
      .trim()
      .toLowerCase();
    const theme: "light" | "dark" =
      themeRaw === "dark" || themeRaw === "1" ? "dark" : "light";
    try {
      const payload = this.schScene.getOrBuild(abs, st.mtimeMs, theme);
      const headers: Record<string, string | number> = {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        "Cache-Control": "no-store",
        "X-SCH-Path": abs,
        "X-SCH-Theme": theme,
        "Content-Length": payload.length,
      };
      if (sessionId) headers["X-SCH-Session"] = sessionId;
      res.writeHead(200, headers);
      res.end(payload);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const code = /not found/i.test(msg) ? 404 : 500;
      res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(msg);
    }
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handleSchviewStatic(req, res, pathname) {
    if (!this.schviewRoot) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("schview missing");
      return;
    }
    const rel = pathname.slice("/schview/".length);
    const full = safeJoinUnder(this.schviewRoot, rel);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    this.serveFile(res, full);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleStep(req, res, u) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    const defStr = String(u.searchParams.get("def") || "").trim();
    if (!defStr) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("missing def=");
      return;
    }
    let abs: string;
    let sessionId: string | undefined;
    try {
      const resolved = this.resolveReadableBoard(u.searchParams.get("session"), u.searchParams.get("path"));
      abs = resolved.board;
      sessionId = resolved.session?.id;
    } catch (e) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(String(e.message || e));
      return;
    }
    try {
      const blob = readStepFromProject(this.sessionDraft(sessionId)?.database.project(abs) ?? loadProject(abs), defStr);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-PCB-Step-Def": defStr,
        "Content-Length": blob.length,
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(blob);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(String(e && e.message ? e.message : e));
    }
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  handleEvents(req, res, u) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const sid = String((u && u.searchParams.get("session")) || "").trim();
    const hub =
      sid && this.sessions && this.sessions.get(sid)
        ? this.sessions.get(sid).sse
        : this.sse;
    const rec = sid && this.sessions?.get(sid);
    const patches = !!rec && u.searchParams.get("patch") === "1";
    let revision: string | undefined;
    if (patches) {
      try { revision = this.sceneVersion(rec.board, this.sessionDraft(sid)); } catch {}
    }
    hub.add(res, patches);
    hub.sendOne(res, "hello", {
      ok: true,
      port: this.port,
      host: "hqpcb-lite",
      revision,
      session: sid || null,
      sessionMode: this.sessions ? this.sessions.mode : "",
    });
    const timer = setInterval(() => {
      try {
        hub.sendOne(res, "heartbeat", { t: Date.now() });
      } catch (_) {}
    }, 15000);
    const cleanup = () => {
      clearInterval(timer);
      hub.remove(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} [u]
   */
  async handleNotify(req, res, u) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    const body = (await readJSON(req)) as {
      session?: string;
      sessionId?: string;
      reload?: string;
      [k: string]: unknown;
    };
    const sid = String(
      (body && (body.session || body.sessionId)) ||
        (u && u.searchParams.get("session")) ||
        ""
    ).trim();
    const hubs: SseHub[] = [];
    if (sid && this.sessions && this.sessions.get(sid)) {
      hubs.push(this.sessions.get(sid)!.sse);
    } else if (this.sessions && this.sessions.map.size) {
      for (const rec of this.sessions.map.values()) hubs.push(rec.sse);
      hubs.push(this.sse);
    } else {
      hubs.push(this.sse);
    }
    for (const h of hubs) {
      if (body && body.reload) {
        h.broadcast("scene.reload", {
          reason: String(body.reload),
          session: sid || null,
        });
      } else {
        h.broadcast("scene.patch", body || {}, "legacy");
        h.broadcast("scene.reload", { reason: "render.patch", session: sid || null });
      }
    }
    this.scene.clear();
    this.schScene.clear();
    writeJSON(res, { ok: true, session: sid || null });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handleShutdown(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    this.sse.broadcast("session.closed", {
      ok: true,
      readonly: true,
      reason: "doc.session.closed",
    });
    writeJSON(res, { ok: true, stopping: true });
    setTimeout(() => {
      if (typeof this.onShutdown === "function") this.onShutdown();
    }, 50);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  handlePluginsList(req, res) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    if (!this.plugins) {
      writeJSON(res, { ok: true, plugins: [] });
      return;
    }
    const list = knownPlugins(this.plugins).map((p) => {
      const item: Record<string, unknown> = {
        id: p.id,
        name: p.name,
        entry: p.entry,
        runtime: p.runtime,
        jco: !!p.jco,
        aot: !!p.aot,
        base: "/api/plugins/" + p.id + "/",
      };
      if ((p as { aotRoot?: string }).aotRoot) {
        item.aotRoot = (p as { aotRoot?: string }).aotRoot;
      }
      return item;
    });
    writeJSON(res, { ok: true, plugins: list });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handlePluginFile(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET/HEAD only");
      return;
    }
    if (!this.plugins) {
      res.writeHead(404);
      res.end();
      return;
    }
    const rest = pathname.slice("/api/plugins/".length).replace(/^\/+|\/+$/g, "");
    if (!rest) return this.handlePluginsList(req, res);
    const parts = rest.split("/");
    const id = parts[0];
    let rel = parts.slice(1).join("/") || "plugin.wasm";
    const plugins = knownPlugins(this.plugins);
    const ent = plugins.find((p) => p.id === id);
    if (!ent) {
      res.writeHead(404);
      res.end();
      return;
    }
    const full = safeJoinUnder(ent.dir, rel);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    setPluginContentType(rel.toLowerCase(), res);
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    if (req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }
    this.serveFile(res, full);
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handlePluginHost(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    const op = String((body && body.op) || "");
    if (!op) {
      writeJSON(res, { ok: false, error: "empty op" });
      return;
    }
    // 独立运行：仅本机兑现；未知 op 立即失败，不再挂桌面/Service 桥。
    const fulfilled = fulfillHostOp(op, body.args || {}, { sessions: this.sessions });
    if (fulfilled) {
      writeJSON(res, fulfilled);
      return;
    }
    writeJSON(res, {
      ok: false,
      result: "",
      error: "standalone lite: unsupported host op " + JSON.stringify(op),
    });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {URL} u
   */
  async handlePluginHostPull(req, res, u) {
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET only");
      return;
    }
    let waitMs = parseInt(String(u.searchParams.get("wait") || "0"), 10);
    if (!Number.isFinite(waitMs) || waitMs < 0) waitMs = 0;
    if (waitMs > 25000) waitMs = 25000;
    const job = await this.bridge.pull(waitMs);
    if (!job) {
      writeJSON(res, { ok: true, empty: true });
      return;
    }
    writeJSON(res, {
      ok: true,
      id: job.id,
      op: job.op,
      args: job.args || {},
    });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   */
  async handlePluginHostReply(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST only");
      return;
    }
    let body;
    try {
      body = await readJSON(req);
    } catch (_) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("bad json");
      return;
    }
    if (!body || !body.id) {
      writeJSON(res, { ok: false, error: "no bridge or empty id" });
      return;
    }
    const ok = this.bridge.complete(String(body.id), {
      ok: !!body.ok,
      result: body.result != null ? String(body.result) : "",
      error: body.error != null ? String(body.error) : "",
    });
    writeJSON(res, { ok });
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @param {string} pathname
   */
  handleStatic(req, res, pathname) {
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const full = safeJoinUnder(this.assets, pathname);
    // 发布包仅保留 gzip 版 OCCT。沿用 Emscripten 请求的原始 URL 和 WASM MIME。
    if (full?.endsWith(".wasm") && !fs.existsSync(full) && fs.existsSync(full + ".gz")) {
      const gzip = fs.readFileSync(full + ".gz");
      res.writeHead(200, { "Content-Type": "application/wasm", "Content-Encoding": "gzip",
        "Content-Length": gzip.length });
      res.end(gzip);
      return;
    }
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    this.serveFile(res, full);
  }

  /**
   * @param {import('http').ServerResponse} res
   * @param {string} filePath
   */
  serveFile(res, filePath) {
    const lower = filePath.toLowerCase();
    // schview / pcbview 静态资源禁止缓存，避免 SSE 改完前端仍吃旧 JS
    const noStore =
      lower.includes(`${path.sep}schview${path.sep}`) ||
      lower.endsWith(`${path.sep}schview`) ||
      lower.includes("/schview/") ||
      lower.endsWith(".html");
    if (lower.endsWith(".html")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
    } else if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    } else if (lower.endsWith(".css")) {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
    } else if (lower.endsWith(".json")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    } else if (lower.endsWith(".wasm")) {
      res.setHeader("Content-Type", "application/wasm");
    } else if (lower.endsWith(".png")) {
      res.setHeader("Content-Type", "image/png");
    } else if (lower.endsWith(".svg")) {
      res.setHeader("Content-Type", "image/svg+xml");
    }
    if (noStore || lower.includes(`${path.sep}schview${path.sep}`) || /[/\\]schview[/\\]/.test(filePath)) {
      res.setHeader("Cache-Control", "no-store");
    }
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { "Content-Length": data.length });
    res.end(data);
  }
}

export { LiteServer, writeJSON, DEFAULT_PORT };
