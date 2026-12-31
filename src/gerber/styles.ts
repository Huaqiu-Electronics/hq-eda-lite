/**
 * 亮暗主题只切换查看器外壳和底色，光绘层始终使用 V5 原色。
 * 视口接管拖动和缩放，内部光绘图像不接受指针事件。
 * 图层的堆叠顺序只在 films 内生效，放大后选中层也不会盖住工具栏与提示。
 * 窄屏将图层面板移到画布下方，各自独立滚动。
 */
export const styles = `
*{box-sizing:border-box}
:root{color-scheme:dark;--bg:#10151f;--grid:#29313e;--panel:#1a212c;--text:#e7edf6;--line:#323b49;--hint:#9cabbf;--hover:#293443;--active:#203e53;--accent:#5bc4fa}
:root[data-theme=light]{color-scheme:light;--bg:#f4f7fb;--grid:#d7dee7;--panel:#fff;--text:#152337;--line:#dce2eb;--hint:#506079;--hover:#f0f4f8;--active:#ddf1ff;--accent:#0467ae}
[hidden]{display:none!important}
body{margin:0;height:100vh;height:100dvh;overflow:hidden;background:var(--panel);color:var(--text);font:14px system-ui,sans-serif;display:flex;flex-direction:column}
header,footer,.row,label,#online,#zoom,.layer{display:flex;align-items:center;gap:10px}
header{padding:11px 18px;border-bottom:1px solid var(--line)}
.logo{color:var(--accent);width:27px;flex:none}
header strong{font-size:17px;letter-spacing:.2px}
#title{margin-left:6px;padding-left:16px;border-left:1px solid var(--line);color:var(--hint);flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button{background:transparent;color:inherit;cursor:pointer;font:inherit;padding:6px 11px;border-radius:6px;border:1px solid var(--line);white-space:nowrap}
button:hover{background:var(--hover)}
button:disabled{opacity:.4;cursor:default}
button.primary{background:#1571cf;border-color:#2386e7;color:white}
button.primary:hover{background:#1467b7}
main{min-height:0;flex:1;display:grid;grid-template-columns:minmax(0,1fr) 300px}
#stage{overflow:hidden;position:relative;background:radial-gradient(circle,var(--grid) 1px,transparent 1.25px) center/20px 20px,var(--bg);touch-action:none;cursor:grab;user-select:none;outline:none}
#stage.dragging{cursor:grabbing}
#stage.over{box-shadow:inset 0 0 0 3px var(--accent)}
#films,#films img{position:absolute;pointer-events:none}
#films{isolation:isolate}
#empty{position:absolute;top:48%;left:50%;transform:translate(-50%,-50%);text-align:center;width:90%;cursor:auto}
#empty svg{width:76px;color:var(--accent)}
h1{font-size:22px;margin:14px 0 0}
p{margin:8px 0 20px;color:var(--hint)}
#browse{padding:8px 20px}
#zoom,#notice{position:absolute;bottom:18px;left:50%;transform:translateX(-50%);padding:4px;gap:3px;background:var(--panel);border:1px solid var(--line);border-radius:9px;box-shadow:0 3px 12px #0002;cursor:auto}
#zoom button{border:none;font-size:18px;padding:3px 11px}
#zoom #fit{font-size:13px;border-left:1px solid var(--line);border-radius:0 5px 5px 0}
#scale{min-width:54px;text-align:center;font-variant-numeric:tabular-nums}
#notice{top:14px;bottom:auto;padding:10px 16px;max-width:90%;overflow-wrap:anywhere}
aside{border-left:1px solid var(--line);display:flex;flex-direction:column;min-height:0;overflow:hidden}
.row{padding:13px 14px;border-bottom:1px solid var(--line);gap:6px}
.row button,.solo{padding:4px 8px;font-size:12px}
#count{flex:1;color:var(--hint);font-size:12px}
#list{flex:1;min-height:0;overflow:auto;padding:6px}
.layer{padding:7px 8px;gap:8px;border-radius:6px}
.layer:hover{background:var(--hover)}
.layer.active{background:var(--active)}
.layer .name{flex:1;min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;font-size:13px;border:0;padding:4px 0}
.layer .name:hover{background:transparent}
.layer.off .name{color:var(--hint)}
.layer i{width:11px;height:11px;flex:none;border-radius:3px}
.layer input{width:15px;height:15px;margin:0;cursor:pointer}
input{accent-color:#218ce3}
.controls{border-top:1px solid var(--line);padding:15px;font-size:13px}
#alpha{flex:1;min-width:50px}
#percent{text-align:right;width:40px}
#meta,pre{color:var(--hint);font:12px/1.65 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 0 0}
details{margin-top:12px;cursor:pointer;color:var(--accent)}
pre{max-height:96px;overflow:auto}
footer{padding:7px 16px;justify-content:space-between;border-top:1px solid var(--line);font-size:12px;color:var(--hint);font-variant-numeric:tabular-nums}
#coords{min-width:186px;text-align:right}
@media(max-width:760px){
main{grid-template-columns:100%;grid-template-rows:60% 40%}
aside{border:0;border-top:1px solid var(--line)}
header{padding:8px;gap:6px;flex-wrap:wrap}
#online{gap:5px}#online button{padding:5px 7px;font-size:12px}
#title{padding-left:6px;margin-left:0}
.row,.controls{padding:6px 12px}#meta{display:none}
footer span:nth-child(2){display:none}
footer{padding:7px;font-size:11px}#coords{min-width:0}
#zoom{bottom:5px}#empty{top:43%}#empty svg{width:46px}
h1{font-size:17px}
}
`;
