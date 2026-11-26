/**
 * 本地 Swagger UI（swagger-ui-dist），避免 COEP 拦截 CDN。
 */
"use strict";

const fs = require("fs");
const path = require("path");

/**
 * @returns {string} swagger-ui-dist 绝对目录
 */
function resolveSwaggerUiDir() {
  try {
    return path.dirname(require.resolve("swagger-ui-dist/package.json"));
  } catch (_) {
    const fallback = path.resolve(
      __dirname,
      "..",
      "..",
      "node_modules",
      "swagger-ui-dist"
    );
    if (fs.existsSync(fallback)) return fallback;
    throw new Error("swagger-ui-dist not found; run npm install in lite/");
  }
}

/**
 * @returns {string} HTML
 */
function swaggerHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>hqpcb-lite API</title>
  <link rel="stylesheet" href="/swagger/ui/swagger-ui.css"/>
  <link rel="icon" type="image/png" href="/swagger/ui/favicon-32x32.png" sizes="32x32"/>
  <style>
    html { box-sizing: border-box; overflow-y: scroll; }
    *, *:before, *:after { box-sizing: inherit; }
    body { margin: 0; background: #fafafa; }
    .topbar { display: none; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/swagger/ui/swagger-ui-bundle.js"></script>
  <script src="/swagger/ui/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function () {
      window.ui = SwaggerUIBundle({
        url: "/openapi.json",
        dom_id: "#swagger-ui",
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        plugins: [SwaggerUIBundle.plugins.DownloadUrl],
        layout: "StandaloneLayout",
        tryItOutEnabled: true,
        validatorUrl: null
      });
    };
  </script>
</body>
</html>`;
}

/**
 * @param {string} filePath
 * @returns {string}
 */
function contentTypeFor(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs"))
    return "text/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".map")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

/**
 * 安全拼接 swagger-ui-dist 下相对路径。
 * @param {string} root
 * @param {string} rel
 * @returns {string|null}
 */
function safeJoin(root, rel) {
  const cleaned = path.posix.normalize("/" + String(rel || "")).replace(/^\/+/, "");
  if (!cleaned || cleaned === "." || cleaned.startsWith("..")) return null;
  const full = path.resolve(root, ...cleaned.split("/"));
  const base = path.resolve(root);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

module.exports = {
  resolveSwaggerUiDir,
  swaggerHtml,
  contentTypeFor,
  safeJoin,
};
