/** 按需运行：npm run build 后执行 node --test tests/objectBrowser.test.cjs。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { knownPlugins } = require('../dist/src/http/plugins.js');
const { packSingleHtml } = require('../dist/src/export/singleHtml.js');

const runtime = path.resolve(__dirname, '../dist');
const pluginId = 'builtin.object_browser';

/** 从实际随包声明读取多脚本入口，避免只验证 main.js 而漏打辅助模块。 */
function entryFiles(dir) {
  const manifest = fs.readFileSync(path.join(dir, 'plugin.yaml'), 'utf8');
  const entry = manifest.split('entry:')[1].split('permissions:')[0];
  return [...entry.matchAll(/^\s+-\s+([^\s]+\.js)\s*$/gm)].map(match => match[1]);
}

test('dist 插件清单提供 ObjectBrowser，随包内容包含声明入口和页面资源', () => {
  const plugin = knownPlugins(path.join(runtime, 'plugins')).find(p => p.id === pluginId);
  assert.ok(plugin, 'HTTP 插件清单必须提供 ObjectBrowser');
  assert.equal(plugin.runtime, 'javascript');
  const entries = entryFiles(plugin.dir);
  assert.ok(entries.length > 1, '保留插件的多脚本入口声明');
  for (const rel of [plugin.entry, ...entries,
    'pages/object_browser/object_browser.hqml',
    'pages/object_browser/object_browser.hqs',
    'pages/object_browser/object_browser.hqss',
    'icons/light/checked.png', 'icons/black/checked.png',
    'i18n/en-US.yaml', 'i18n/zh-CN.yaml']) {
    assert.ok(fs.statSync(path.join(plugin.dir, rel)).isFile(), rel);
  }
});

test('PCB 单文件 HTML 嵌入真实 ObjectBrowser 脚本与资源，并提供切换入口', () => {
  const result = packSingleHtml(path.resolve(__dirname, '../samples/04_all_basics.hqpcbx'),
    zlib.gzipSync(Buffer.alloc(0)), {
      pcbAssetsRoot: path.join(runtime, 'pcbview'),
      schviewRoot: path.join(runtime, 'schview'),
      pluginsRoot: path.join(runtime, 'plugins'),
    });
  const html = result.html.toString('utf8');
  const config = JSON.parse(html.match(/<script>window\.__PCBVIEW__ = (.*);<\/script>/)[1]);
  assert.ok(config.plugins.some(plugin => plugin.id === pluginId));
  const embedded = config.jsPluginStaticGzip[pluginId];
  const pluginDir = path.join(runtime, 'plugins/PCB/ObjectBrowser');
  for (const rel of [...entryFiles(pluginDir),
    'pages/object_browser/object_browser.hqml', 'icons/light/checked.png']) {
    const content = zlib.gunzipSync(Buffer.from(embedded[rel], 'base64'));
    assert.deepEqual(content, fs.readFileSync(path.join(pluginDir, rel)), rel);
  }
  assert.match(html, /id="left-dock-tabs"/);
  assert.match(html, /data-left-tab="browser"/);
});
