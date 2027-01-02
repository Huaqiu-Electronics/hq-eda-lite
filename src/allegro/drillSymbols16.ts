import { ncGlyphStrokes } from "./ncGlyph.js";
import type { NativeIndex } from "./objects.js";
import { emptyPt, type AllegroBoard } from "./types.js";
import { chain, type OutlineFilm16 } from "./silkFilm16.js";

/** 千分之一度。整 30° 的有理分量精确求值，防止半格端点跨过舍入边界。 */
export function slotSin(angle: number): number {
  if (angle % 30000) return Math.sin(angle*Math.PI/180000);
  const s = Math.sqrt(3)/2;
  return [0,0.5,s,1,s,0.5,0,-0.5,-s,-1,-s,-0.5][((angle/30000)%12+12)%12]!;
}

/** 仅用于 Native16 的实体槽标。长轴方向为合成后的毫度，所有顶点相对孔心。 */
function physicalDrillSlot16(angle: number, length: number, width: number): [number, number][] {
  const radius = Math.round(width/2), span = Math.round(length/2)-radius;
  // 整度方向只用于孔标外框。实际放置、孔心偏移和独立图例仍保留毫度。
  const theta = Math.round(angle/1000)*1000;
  const c = slotSin(90000-theta), d = slotSin(theta);
  const cx = Math.round(span*c), cy = Math.round(span*d);
  // 圆心和切点分别落格，再从第一切点相对于圆心的向量展开半圆。
  const u = Math.round(span*c-radius*d)-cx, v = Math.round(span*d+radius*c)-cy;
  const endX = Math.round(span*c+radius*d), endY = Math.round(span*d-radius*c);
  const points: [number,number][] = [];
  for (const side of [1,-1]) {
    for (let i=0; i<=18; i++) {
      const x = slotSin(90000-i*10000), y = slotSin(i*10000);
      points.push([side*(cx+u*x+v*y),side*(cy+v*x-u*y)]);
    }
    // 半圆终点与独立切点不重合时，以真实短边连接到公切线。
    if (cx-u!==endX || cy-v!==endY) points.push([side*endX,side*endY]);
  }
  return points;
}

/** 两种布局只共享 NC 样式的几何定义，各自解析实例、孔栈和图例。 */
export function drillProjector(board: AllegroBoard, widthMm: number, fabSheet?: number, copperLayer?: number) {
  const result: NonNullable<AllegroBoard["drillSymbols"]> = [];
  const page = fabSheet ? {fabSheet} : {};
  const mm = (v: number) => board.units.rawToMm(v);
  function add(x: number,y: number,dx: number,dy: number,code: number,style: number, angle = 0, rotateRect = false, physicalSlot16 = false) {
    if (dx <= 0 || dy <= 0) return;
    const xMm = mm(Math.round(x)), yMm = mm(Math.round(y));
    // 工具号为小端打包字符。样式中只冗余存首字节，拒绝嵌入零及非打印字节。
    let letter = "";
    for (let value = code; value; value >>>= 8) {
      const ch = value & 255;
      if (ch < 32 || ch > 126) return;
      letter += String.fromCharCode(ch);
    }
    if (letter === " ") letter = "";
    // 标准圆与半径字框可成组，独立尺寸的字框需要保留自己的高度。
    if (style === 2 && letter.length === 1 && letter !== "+" && dx === dy) {
      // mil、inch、mm、cm、µm 在万分之一毫米上均为整数。先乘整数再除，
      // 避免先乘 0.0254 时将精确半 DBU 的字框向下舍入。
      const unit = Math.round(board.units.unitToMm()*10000);
      const diameterMm = dx*unit/(board.units.divOrDef()*10000);
      result.push({xMm,yMm,diameterMm,letter,widthMm,...page});
      return;
    }
    const r = dx/2, h = dy/2;
    // 普通孔标保留半径和正多边形顶点，在正式路径写入时量化。
    // 源长槽的切点仍先落到局部网格。
    const slot = style === 11 || style === 12;
    const localMm = (v: number) => (slot ? Math.floor(v + 0.5) : v) *
      board.units.unitToMm() / board.units.divOrDef();
    const point = (a: number, b: number) => ({...emptyPt(),xMm:xMm+localMm(a),yMm:yMm+localMm(b)});
    // 首笔序号只在当前板内有效。同一坐标的不同孔标也独立建树。
    const drillGroup = board.gfx.length+1;
    const stroke = (closed: boolean, ...v: [number,number][]) => board.gfx.push({
      layerIndex:copperLayer ?? 0, use:copperLayer === undefined ? "dimension" : "etch", ...page, filmMember16:true, widthMm, filled:false, closed,
      drillGroup,drillXMm:xMm,drillYMm:yMm,
      pts:v.map(([a,b]) => point(a,b)),
    });
    // NC 样式号来自孔栈或图例，十字的两笔不相连。半径、角点在局部源网格上量化。
    // 两轴严格相等时只剩两段半圆，按完整的 36 笔圆周发布。
    const roundSlot = (style === 11 || style === 12) && dx === dy;
    switch (roundSlot ? 2 : style) {
      case 0: break; // 独立字符
      case 2:
        // 与标准 NC 圆标一致，从右端沿顺时针每十度落笔，独立文字不改变外环。
        stroke(true,...Array.from({length:36},(_,i): [number,number] =>
          [r*Math.cos(i*Math.PI/18),-r*Math.sin(i*Math.PI/18)]));
        break;
      case 3: {
        const a = r*(Math.SQRT2-1);
        stroke(true,[a,-r],[-a,-r],[-r,-a],[-r,a],[-a,r],[a,r],[r,a],[r,-a]);
        break;
      }
      case 4:
        stroke(false,[r,0],[-r,0]);
        stroke(false,[0,r],[0,-r]);
        break;
      case 5: stroke(true,[r,r],[r,-r],[-r,-r],[-r,r]); break;
      case 6: {
        const vertices: [number,number][] = [[r,h],[r,-h],[-r,-h],[-r,h]];
        // 物理矩形孔的轮廓随实例旋转，工具号仍水平排版。
        const c = slotSin(90000-angle), s = slotSin(angle);
        stroke(true,...(rotateRect ? vertices.map(([x,y]): [number,number] => [x*c-y*s,x*s+y*c])
          : vertices));
        break;
      }
      case 7: stroke(true,[r,0],[0,-r],[-r,0],[0,r]); break;
      case 11: case 12: {
        // NC 长槽由两段公切线和两组十度笔画组成，旋转仅作用于外形。
        const radius = style === 11 ? h : r, span = (style === 11 ? r : h) - radius;
        if (span <= 0) return;
        const theta = angle - (style === 12 ? 90000 : 0);
        if (physicalSlot16) {
          stroke(true,...physicalDrillSlot16(theta, Math.max(dx,dy), Math.min(dx,dy)));
          break;
        }
        const c = slotSin(90000-theta), d = slotSin(theta);
        const ends: [number,number][] = [];
        for (const side of [1,-1]) for (let i = 0; i <= 18; i++) {
          const t = i*10000;
          const u = side*(span+radius*slotSin(t)), v = side*radius*slotSin(90000-t);
          ends.push([u*c-v*d, u*d+v*c]);
        }
        stroke(true,...ends);
        break;
      }
      case 15: case 16: {
        const a = r*Math.sqrt(3)/2;
        const hex: [number,number][] = [[r,0],[r/2,a],[-r/2,a],[-r,0],[-r/2,-a],[r/2,-a]];
        stroke(true,...hex.map(([x,y]): [number,number] => style === 15 ? [x,y] : [-y,x]));
        break;
      }
      case 18: stroke(true,[0,r],[r,-r],[-r,-r]); break;
      default: return;
    }
    if (!letter) return;
    // NC 的加号是贯穿字框的两条轴线，和正文中有边距的加号尺寸不同。
    if (letter === "+" && style !== 4) {
      const a = style ? r/2 : r, b = style ? h/2 : h;
      stroke(false,[a,0],[-a,0]);
      stroke(false,[0,b],[0,-b]);
      return;
    }
    // 无框工具号占完整字框。矩形取短边，圆形的字框按独立高度定义。
    const cell = style === 0 ? dx : style === 2 ? h : [6,11,12].includes(style) ? Math.min(r,h) : r;
    if (style === 0 || letter.length > 1) {
      const paths = ncGlyphStrokes(letter, cell, style === 4);
      for (const path of paths) stroke(false, ...path);
      if (paths.length) return;
    }
    // 带框单字符仍是可编辑的子标签。十字标识的文字位于右上象限。
    const size = mm(cell);
    board.texts.push({...(style ? {drillGroup} : {drillLetter:true}),text:letter,xMm:style === 4 ? xMm+letter.length*size/2 : xMm,
      yMm:!style || style === 4 ? yMm : yMm-size/2,align:"center",heightMm:size,charWidthMm:size,
      advanceMm:size,strokeGridMm:mm(1),strokeMm:widthMm,angleDeg:0,use:"dimension",...page,filmMember16:true});
  }
  return {add,result};
}

/** 通过原生已放置孔的显式引用取得 NC 钻孔图。图例另有一条板级 0x0c 链。 */
export function readDrillSymbols16(index: NativeIndex, board: AllegroBoard, codes: ReadonlySet<number>, widthMm: number,
                                   {drillSpan, fabSheet}: Pick<OutlineFilm16,"drillSpan"|"fabSheet"> = {}) {
  const {add,result} = drillProjector(board,widthMm,fabSheet);
  if (!(widthMm > 0)) return result;
  const w = (at: number) => index.word(at);
  const legends = new Map<number,number>();
  for (let i=index.objectStart; i+56<=index.data.length; i+=4) {
    const h=w(i);
    if ((h & 0xffffff)!==0x07000c || !w(i+4)) continue;
    const id=w(i+4);
    legends.set(id,legends.has(id) ? -1 : i);
  }
  // 断链、歧义键、其它制片的图例或图例自身回显错误均不能为孔栈作证。
  const selected = chain(index.data,legends,w(0xbc),w(0xc0)).filter(at =>
    codes.has(w(at)>>>16) && (w(at+20)>>>8)===(w(at+24)&255));
  const verified = new Set(selected.map(at =>
    [w(at+20)&255,w(at+24),w(at+36),w(at+40)].join("/")));
  function stack(at: number, x: number, y: number, angle = 0, mirrored = false) {
    if (at < 0 || at+72 > index.data.length || !w(at+16)) return;
    const style = w(at+40);
    // 0x1c 的工具号是最多四字节的 C 字符串，终止符之后可能保留旧字符。
    let length = 0;
    while (length < 4 && index.data[at+68+length]) length++;
    const letter = length ? index.data.readUIntLE(at+68,length) : 0;
    // 多字符工具号可以没有单字回显。仅接受同片图例核实的完整号码、样式和两轴尺寸。
    // 非零冲突回显始终拒绝，不能用图例覆盖它。
    const echo = (style >>> 16)&255;
    if (echo !== (letter & 255) && (echo || length < 2 ||
        !verified.has([style&255,letter,w(at+24),w(at+28)].join("/")))) return;
    // Native16 普通圆钻的槽形符号方向属孔栈。物理槽孔按实例角度旋转。
    const kind = style & 255;
    const holeType = w(at+44);
    const fixed = holeType === 0x10000 && (kind === 11 || kind === 12);
    // 钻孔偏移随局部 PIN 的镜像与旋转，独立于孔标外框方向。
    const u = (w(at+32)|0)*(mirrored ? -1 : 1), v = w(at+36)|0;
    const c = slotSin(90000-angle), s = slotSin(angle);
    add(x+u*c-v*s,y+u*s+v*c,w(at+24)|0,w(at+28)|0,letter,kind,fixed ? 0 : angle,holeType === 0x10800,holeType === 0x10400);
  }
  for (const via of board.vias) {
    // 过孔的物理层跨已完成镜像，不能用名义上的栈层号分片。
    if (drillSpan && (via.layerFromIndex !== drillSpan[0] || via.layerToIndex !== drillSpan[1])) continue;
    const at = index.find(0x33,via.sourceKey ?? 0);
    // VIA 的实例制片标志与 padstack 定义分开。同一栈的孔可以有不同的标志。
    if (at < 0 || !(w(at) & 0x10000000)) continue;
    stack(index.find(0x1c,w(at+36)),w(at+24)|0,w(at+28)|0);
  }
  // 元件通孔只进入全跨页，独立图例始终由成员表选择。
  if (!drillSpan || (drillSpan[0] === 0 && drillSpan[1] === board.copperCount-1)) for (const pad of board.pads) {
    if (!(pad.drillMm > 0)) continue;
    const def = index.find(0x0d,pad.sourcePinKey), place = index.find(0x2d,pad.sourceInstKey);
    if (def < 0 || place < 0) continue;
    // 以放置实例为原点，在 BRD 整数网格上只舍入一次，包含无位号机械孔。
    const mirrored = (w(place) >>> 16) === 1;
    const x = (w(def+16)|0) * (mirrored ? -1 : 1), y = w(def+20)|0;
    const rad = (w(place+24)|0) * Math.PI / 180000;
    stack(index.find(0x1c,w(def+24)), (w(place+28)|0)+x*Math.cos(rad)-y*Math.sin(rad),
      (w(place+32)|0)+x*Math.sin(rad)+y*Math.cos(rad),
      (w(place+24)|0) + (mirrored ? -1 : 1)*(w(def+36)|0),mirrored);
  }
  // 图例自身仍在实例之后投影，沿用源文件的出片顺序。
  for (const at of selected) {
    // 独立矩形图例在 +52 保存外框角度，工具号仍水平排版。
    add(w(at+28)|0,w(at+32)|0,w(at+36)|0,w(at+40)|0,w(at+24),w(at+20)&255,w(at+52)|0,true);
  }
  return result;
}
