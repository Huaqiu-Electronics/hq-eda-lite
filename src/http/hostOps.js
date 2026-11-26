/**
 * 本机独立兑现浏览器 plugin host op。
 */
"use strict";

const VERSION = "0.1.0";

/**
 * @param {string} op
 * @param {any} args
 * @param {{sessions?:import('../session/hub').SessionHub|null}} [ctx]
 * @returns {{ok:boolean,result:string,error:string}|null}
 *   null 表示本层无法处理。
 */
function fulfillHostOp(op, args, ctx) {
  const name = String(op || "");
  const a = args && typeof args === "object" ? args : {};
  try {
    if (name === "project_path") {
      const sid = String(a.session || a.sessionId || "").trim();
      if (sid && ctx && ctx.sessions) {
        const rec = ctx.sessions.get(sid);
        if (rec) return { ok: true, result: rec.board, error: "" };
        return { ok: false, result: "", error: "unknown session" };
      }
      if (a.path) return { ok: true, result: String(a.path), error: "" };
      if (ctx && ctx.sessions && ctx.sessions.mode === "single" && ctx.sessions.currentId) {
        const rec = ctx.sessions.get(ctx.sessions.currentId);
        if (rec) return { ok: true, result: rec.board, error: "" };
      }
      return { ok: false, result: "", error: "no project path" };
    }
    if (name === "execute_cmdlet" || name === "execute_cmdlet_line") {
      const line = String(a.line || a.cmd || a.text || "").trim().toLowerCase();
      if (line === "ping") {
        return { ok: true, result: JSON.stringify({ ok: true, host: "hqpcb-lite" }), error: "" };
      }
      if (line === "version") {
        return {
          ok: true,
          result: JSON.stringify({ ok: true, host: "hqpcb-lite", version: VERSION }),
          error: "",
        };
      }
      return {
        ok: false,
        result: "",
        error: "standalone lite: unsupported cmdlet " + JSON.stringify(line),
      };
    }
    if (name === "query") {
      return {
        ok: false,
        result: "",
        error: "standalone lite: query not available without design kernel",
      };
    }
  } catch (e) {
    return {
      ok: false,
      result: "",
      error: String(e && e.message ? e.message : e),
    };
  }
  return null;
}

module.exports = { fulfillHostOp, VERSION };
