import { loadAltiumBoard } from "../src/altium/scan";
import path from "path";
const OX=97.8,OY=25.4;
const b = loadAltiumBoard(path.resolve("../temp-samples/Altium_400plus/AD004/Board.PcbDoc"));
// bottom copper near 120, 36-39
for (const p of b.polys) {
  if (p.altiumLayer!==32) continue;
  for (const src of [{t:'base',pts:p.pts}, ...p.islands.map((i,n)=>({t:'isl'+n,pts:i.pts}))]) {
    const xs=src.pts.map(q=>q.xMm-OX), ys=src.pts.map(q=>q.yMm-OY);
    if (!xs.length) continue;
    if (Math.min(...xs)<124 && Math.max(...xs)>119 && Math.min(...ys)<39 && Math.max(...ys)>36) {
      const near=[...src.pts].filter(q=>Math.abs(q.yMm-OY-38.5)<0.05||Math.abs(q.yMm-OY-36.69)<0.05)
        .map(q=>({x:+(q.xMm-OX).toFixed(4),y:+(q.yMm-OY).toFixed(5),arc:!!q.isArc}));
      console.log('poly',p.netName,src.t,'n',src.pts.length,'bb',[Math.min(...xs),Math.max(...xs),Math.min(...ys),Math.max(...ys)].map(v=>+v.toFixed(3)),'near',near.slice(0,8));
    }
  }
}
for (const pad of b.pads) {
  if (pad.altiumLayer!==32 && !(pad.thruHole)) continue;
  const x=pad.xMm-OX, y=pad.yMm-OY;
  if (x>118 && x<125 && y>35 && y<40) {
    console.log('pad',pad.name,{ref:b.comps[pad.compIndex]?.refdes,x:+x.toFixed(4),y:+y.toFixed(4),sx:pad.sizeXMm,sy:pad.sizeYMm,bot:[pad.sizeBotXMm,pad.sizeBotYMm],shape:pad.shapeBot,r:pad.cornerRMm,pct:pad.cornerPct,ang:pad.angleDeg});
  }
}
for (const f of b.fills) {
  if (f.altiumLayer!==32) continue;
  const x1=Math.min(f.x1Mm,f.x2Mm)-OX, x2=Math.max(f.x1Mm,f.x2Mm)-OX;
  const y1=Math.min(f.y1Mm,f.y2Mm)-OY, y2=Math.max(f.y1Mm,f.y2Mm)-OY;
  if (x1<125 && x2>118 && y1<40 && y2>35)
    console.log('fill',{ref:f.compIndex>=0?b.comps[f.compIndex]?.refdes:null,bb:[x1,x2,y1,y2].map(v=>+v.toFixed(4)),ang:f.angleDeg});
}
