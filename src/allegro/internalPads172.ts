/** 16.x 负片热连接、16.6 修订 3 与 17.2 正片的分层普通盘。只使用放置属性和源端点链，不从铜面包络推算连接。 */
import { i32, u32 } from "./buf.js";
import { incident172 } from "./trackScan17.js";
import type { AllegroBoard, AllegroPad, AllegroPadLayer } from "./types.js";

type Index = Map<number, number>;

/** 同域重复键没有唯一对象。 */
function add(index: Index, key: number, at: number) {
  if (key) index.set(key, index.has(key) ? -1 : at);
}

/** 16.6 修订 3 放置 +40、17.2 放置 +48 所属的 SYMBOL 实例链。只有链完整回到放置且脚键唯一才能解释实例字段。 */
function validPinMembers(data:Buffer, owner:number, head:number, parentOffset:number, symbols:Index, members:Index) {
  const visited=new Set<number>();
  for (let key=head; key!==owner;) {
    const at=symbols.get(key) ?? -1;
    if (at<0 || visited.has(key) || u32(data,at+parentOffset)!==owner) return;
    visited.add(key);
    const pin=u32(data,at+parentOffset+8);
    if (!pin || members.get(pin)!==at) return;
    key=u32(data,at+parentOffset-4);
  }
  return visited.size===members.size;
}

/** 0x23 的两端各自保存实例键、后继和板坐标。全链必须唯一回指本实例并给出同一位置。 */
function pinEndpoint(data:Buffer, at:number, links:Index, legacy:boolean): AllegroPad["instanceCenterRaw"] {
  const symbol=u32(data,at+4), visited=new Set<number>();
  let result:AllegroPad["instanceCenterRaw"];
  for (let key=u32(data,at+(legacy ? 40 : 44));key;) {
    const j=links.get(key)??-1;
    if (j<0 || visited.has(key)) return;
    visited.add(key);
    const a=u32(data,j+20)===symbol, b=u32(data,j+28)===symbol;
    if (a===b) return;
    const side=a?0:8;
    const x=i32(data,j+36+side), y=i32(data,j+40+side);
    if (result && (result[0]!==x || result[1]!==y)) return;
    result=[x,y];
    key=u32(data,j+24+side);
  }
  return result;
}

/** Compare complete sets in the ordinary PIN domain, never tool frequencies.
 * For each positive layer DYNAMIC either retains every PIN or suppresses unused electrical PINs.
 * A missing mandatory tool or an ambiguous set cannot authorise removing anything.
 */
function resolveDynamicPins(board: AllegroBoard, verified: Set<number>, retained: Set<number>,
                            mirrored: Set<number>, connected: (p:AllegroPad)=>Set<number>|undefined) {
  const scale = board.filmMetric ? 1 : 25.4;
  const size = (mm:number) => Math.round(mm * 100000 / scale);
  const hits = new Map<AllegroPad,Set<number>>();
  for (let lid=1; lid+1<board.copperCount; ++lid) {
    const tools=board.darkPinTools?.[lid];
    if (!tools?.size || !board.filmPinByLayer[lid] || board.plotNegByLayer[lid] ||
        !board.suppressDynamicByLayer[lid]) continue;
    const all=new Set<string>(), required=new Set<string>(), unused: [AllegroPad,AllegroPadLayer][]=[];
    let complete=true;
    for (const pin of board.pads) {
      if (!pin.drillMm || pin.boardLevel) continue;
      const local=mirrored.has(pin.sourceInstKey) ? board.copperCount-1-lid : lid;
      const slots=pin.layerGeometries.filter(g=>g.layerIndex===local);
      if (!slots.length) continue;
      const g=slots[0]!;
      // Do not substitute a bounding box for an unknown tool or a thermal flash.
      const kind=g.figType===2 ? "CIRCLE" : g.figType===5 ? "SQUARE" : g.figType===11 ? "OBLONG" : "";
      if (!verified.has(pin.sourceInstKey) || slots.length!==1 || !kind ||
          g.thermalConnected || g.suppressRegular || !(size(g.sizeXMm)>0 && size(g.sizeYMm)>0) ||
          (g.figType!==11 && g.sizeXMm!==g.sizeYMm)) { complete=false; break; }
      const key=kind+"/"+size(g.sizeXMm)+"/"+size(g.sizeYMm);
      all.add(key);
      // Keep mechanical pins, stack retention and explicit placement properties on every layer.
      if (!pin.isMechanical && !pin.keepUnusedInternal && !retained.has(pin.sourceInstKey)) {
        const layers=hits.get(pin) ?? connected(pin);
        if (!layers) { complete=false; break; }
        hits.set(pin,layers);
        if (!layers.has(lid)) { unused.push([pin,g]); continue; }
      }
      required.add(key);
    }
    // Projection onto all must be exactly required, a strict subset of all.
    if (!complete || required.size===all.size || [...all].some(k=>tools.has(k)!==required.has(k))) continue;
    for (const [pin,slot] of unused)
      pin.layerGeometries=pin.layerGeometries.map(g=>g===slot ? {...g,suppressRegular:true} : g);
  }
}

export function resolveInternalPads172(data: Buffer, start: number, board: AllegroBoard, layers: Set<number>) {
  if (data.length < 4) return;
  const magic = u32(data,0);
  // 热槽和反焊盘的负片选择与正片未用盘开关独立。只在已验证的旧 PIN 布局上读取。
  const classic = magic === 0x130402 || magic === 0x130c03;
  // 静态 YES 的普通过孔单独核实。DYNAMIC 的 0x600 层由 layers 负责。
  const direct = new Set<number>();
  const rev4 = magic === 0x131504;
  const rev3 = magic === 0x131503;
  const via16 = rev3 || rev4;
  if (magic === 0x140400 || classic || via16) for (let i=1; i+1<board.copperCount; ++i) {
    // 16.6 只处理明确含本层 VIA 的独立正片信号层。
    if (via16 && (board.layerTypes?.[i] !== "signal" || !board.filmViaByLayer?.[i] ||
        board.filmViaMembers?.[i]?.length)) continue;
    if (board.viaSuppressByLayer?.[i] && board.suppressDynamicByLayer?.[i] === false &&
        !board.plotNegByLayer?.[i] && !layers.has(i)) direct.add(i);
  }
  const surface=magic===0x140400 && board.pads.some(p=>!p.drillMm && p.layerGeometries.some(l=>l.singleCopperSlot));
  // 16.6 修订 4 的 0x2d 和 0x32 均从 +40 入链，只读取已核实的实例坐标。
  const supportsInstances=via16 || magic===0x140400;
  const rotated=new Set(supportsInstances ? board.comps.filter(c=>c.angleDeg%90).map(c=>c.key) : []);
  const inspectInstances=surface || rotated.size>0;
  // 没有完整制片表时修订 4 仍只做实例检查及原有静态过孔选择。
  const checkPins=rev4 && board.darkPinTools?.some(t=>t?.size);
  const extentOnly=rev4 ? !checkPins : (!classic && !layers.size && !direct.size);
  if (classic ? !direct.size && !board.plotNegByLayer?.some(Boolean) :
      (extentOnly && !inspectInstances && !direct.size) || !supportsInstances) return;
  const symbols:Index=new Map(), links:Index=new Map(), instanceOwners=new Set<number>();
  const pinDefs: Index = new Map(), stacks: Index = new Map(), branches: Index = new Map(), protectedVias = new Set<number>();
  const legacy = magic !== 0x140400;
  const incoming = new Map<number,number>(), shapes: Index = new Map();
  const pinOwner = legacy ? 24 : 28;
  const tracks: Index = new Map(), contacts: Index = new Map(), vias: Index = new Map();
  const placements: Index = new Map(), properties: Index = new Map();
  const pins = new Map<number,Index>();
  for (let at = start; at+16 <= data.length; at += 4) {
    const tag = u32(data,at), type = tag & 0xffffff, key = u32(data,at+4);
    // 反查两个端点，区分真实空链与丢头、断尾。自环只计一条记录。
    const edgeType = type & 0xfffdff;
    // 此端点只提供坐标，不参与电气连通判定。
    if (rotated.size && tag===0x01010023 && at+52<=data.length) add(links,key,at);
    // 只核对实例时无需建立走线、过孔或属性索引。
    if (extentOnly && !direct.size && edgeType!==0x0c0032 && (tag&255)!==0x2d) continue;
    if ((classic || checkPins || direct.size) && (edgeType === 0x060005 || edgeType === 0x060009) &&
        at+(legacy ? 48 : 56) <= data.length) {
      const pos = at+(edgeType === 0x060005 ? (legacy ? 28 : 36) : (legacy ? 24 : 28));
      const a = u32(data,pos), b = u32(data,pos+12);
      if (a) incoming.set(a,(incoming.get(a) ?? 0)+1);
      if (b && b !== a) incoming.set(b,(incoming.get(b) ?? 0)+1);
    }
    // 旧版 CONTACT 头的层号可与实际铜岛不同。只认登记的 ETCH SHAPE 父键。
    // 旧版 PIN +24 必须直接引用已登记栈，间接引用不借用板级默认盘。
    if (classic && direct.size && (tag&65535)===13 && at+28<=data.length) add(pinDefs,key,at);
    if (direct.size && tag === 4) add(branches,key,at);
    if (direct.size && tag === 0x1c && at+52 <= data.length) add(stacks,key,at);
    if (direct.size && tag === 0x02830003 && at+24 <= data.length && u32(data,at+16) === 0x65)
      protectedVias.add(u32(data,at+12));
    if ((classic || direct.size) && edgeType === 0x060028 && at+36 <= data.length) add(shapes,key,at);
    else if ((type === 0x060005 || type === 0x060205) && at+68 <= data.length) add(tracks,key,at);
    else if ((type === 0x060009 || ((classic || via16) && type === 0x060209)) && at+48 <= data.length) add(contacts,key,at);
    else if ((tag & 0xff) === 0x2d && data[at+1]! <= 2 && at+68 <= data.length) add(placements,key,at);
    else if ((tag & 65535) === 0x30 || ((tag & 65535) === 3 && (legacy || (at+24 <= data.length && !u32(data,at+20)))))
      add(properties,key,at);
    else if ((type === 0x0c0032 || type === 0x0c0232) && at+(classic ? 76 : 84) <= data.length) {
      if (inspectInstances) add(symbols,key,at);
      const owner = u32(data,at+pinOwner);
      if (!pins.has(owner)) pins.set(owner,new Map());
      add(pins.get(owner)!,u32(data,at+pinOwner+8),at);
    } else if ((!legacy || via16) && (type & 0xff00ff) === 0x120033 && data[at+1]! <= 2 && at+80 <= data.length)
      add(vias,key,at);
  }
  // 属性在 0x2d 的字串、属性混合链上。仅从正确链首可达的布尔属性可以保盘。
  const retained = new Set<number>(), mirrored = new Set<number>();
  const verified = new Set<number>();
  for (const comp of board.comps) {
    if (comp.onBottom) mirrored.add(comp.key);
    const at = placements.get(comp.key);
    // 旧版 +12 指向 COMP。属性节点无父键，须沿 +8 回到同一放置。
    const parent = legacy ? comp.componentKey : comp.definitionKey;
    if (at === undefined || at < 0 || !parent || u32(data,at+12) !== parent) continue;
    const members=pins.get(comp.key);
    if ((surface || rotated.has(comp.key)) && members &&
        validPinMembers(data,comp.key,u32(data,at+(legacy?40:48)),pinOwner,symbols,members)) instanceOwners.add(comp.key);
    if (extentOnly) continue;
    let key = u32(data,at+(legacy ? 44 : 52));
    const empty = !key;
    let keep = false;
    const visited = new Set<number>();
    while (key && key !== comp.key && !visited.has(key)) {
      visited.add(key);
      const p = properties.get(key);
      if (p === undefined || p < 0 || (!legacy && u32(data,p+12) !== comp.key)) break;
      if (u32(data,p) === 0x02830003 && u32(data,p+(legacy ? 12 : 16)) === 0x65) {
        keep = true;
        if (!legacy) break;
      }
      key = u32(data,p+8);
    }
    if (legacy && !empty && key !== comp.key) continue;
    verified.add(comp.key);
    if (keep) retained.add(comp.key);
  }
  // 同一模板的不同放置不能共享实例位置或空外框。
  if (instanceOwners.size) for (const pin of board.pads) {
    if (pin.boardLevel || !instanceOwners.has(pin.sourceInstKey)) continue;
    const at=pins.get(pin.sourceInstKey)?.get(pin.sourcePinKey) ?? -1;
    if (at<0) continue;
    if (rotated.has(pin.sourceInstKey)) pin.instanceCenterRaw=pinEndpoint(data,at,links,legacy);
    // 四个边界字只用于已验证的 17.2 单槽表贴空外框，不从范围推测盘心。
    if (legacy || pin.drillMm || u32(data,at+68) || u32(data,at+72) || u32(data,at+76) || u32(data,at+80)) continue;
    pin.layerGeometries=pin.layerGeometries.map(l=>
      l.singleCopperSlot && l.layerIndex>=0 ? {...l,suppressRegular:true} : l);
  }
  if (extentOnly && !direct.size) return;
  // 完整链的空集才表示没有连接。断链或类型歧义时不提交本次分层选择。
  function connected(at: number | undefined, offset: number, branch = 0) {
    if (at === undefined || at < 0 || !u32(data,at+4)) return;
    const keys = incident172(data,u32(data,at+4),at,tracks,contacts,offset);
    if (u32(data,at+offset) && !keys.size) return;
    if ((classic || checkPins || branch) && keys.size !== (incoming.get(u32(data,at+4)) ?? 0)) return;
    const out = new Set<number>();
    for (const key of keys) {
      const edge = tracks.get(key) ?? contacts.get(key)!;
      let lid = data[edge+3]!;
      // 修订 4 允许其它层接到元件脚。端点链仍须完整，跨层 SHAPE 不能充当本层证据。
      if (via16 && lid >= board.copperCount) return;
      if (branch && tracks.has(key) && u32(data,edge+12) !== branch) return;
      if ((classic || branch) && contacts.has(key)) {
        // 另一端必须唯一指向同一分支的实铜岛。17.2 还要求 CONTACT 层与岛一致。
        const first = edge + (legacy ? 24 : 28);
        const other = u32(data,first+(u32(data,first) === u32(data,at+4) ? 12 : 0));
        const shape = shapes.get(other) ?? -1;
        if (rev4 && !direct.has(lid) && !shapes.has(other)) continue;
        if (shape < 0 || !u32(data,at+12) || u32(data,shape+12) !== u32(data,at+12)) return;
        if (branch && (!legacy || via16) && lid !== data[shape+3]) return;
        lid = data[shape+3]!;
      }
      if (lid >= board.copperCount) return;
      out.add(lid);
    }
    return out;
  }
  if (rev4) {
    // 引脚只读取本实例的 TRACK 和 CONTACT 层，静态过孔策略不变。
    if (checkPins) resolveDynamicPins(board,verified,retained,mirrored,
      pin=>connected(pins.get(pin.sourceInstKey)?.get(pin.sourcePinKey),pinOwner+4));
    // 逐孔验证整层后一次性提交，任一孔为盲埋、间接、断链或无普通槽时保留原定义。
    if (!board.vias.length || !direct.size) return;
    const nets = new Set(board.nets.map(n=>n.key)), selected: Set<number>[] = [];
    for (const via of board.vias) {
      const at=vias.get(via.sourceKey) ?? -1, stack=stacks.get(via.padKey) ?? -1;
      if (at<0 || stack<0 || u32(data,at+36)!==via.padKey || protectedVias.has(via.sourceKey) ||
          via.layerFromIndex!==0 || via.layerToIndex!==board.copperCount-1 ||
          data[stack+43]!==2 || (u32(data,stack+48)>>>16)!==board.copperCount) return;
      const branch=u32(data,at+12), parent=branches.get(branch) ?? -1;
      if (!branch || parent<0 || !nets.has(u32(data,parent+12))) return;
      const hits=connected(at,32,branch);
      if (!hits || !u32(data,at+32)) return;
      for (const lid of direct) {
        const slots=via.layerGeometries.filter(l=>l.layerIndex===lid);
        if (slots.length!==1 || !(slots[0]!.sizeXMm>0 && slots[0]!.sizeYMm>0)) return;
      }
      selected.push(hits);
    }
    // 同一栈可被连通状态不同的实例共享。只复制本层普通盘，热槽、反焊盘和技术层保持原值。
    board.vias.forEach((via,i)=>{
      via.layerGeometries=via.layerGeometries.map(l=>direct.has(l.layerIndex) && !selected[i]!.has(l.layerIndex)
        ? {...l,sizeXMm:0,sizeYMm:0} : l);
    });
    board.resolvedViaLayers=direct;
    return;
  }
  if (classic) {
    // 旧版正片 YES 只处理有真实端点的直接栈通孔脚。整栈、放置保留和机械孔优先。
    if (direct.size) {
      const nets = new Set(board.nets.map(n=>n.key));
      for (const pin of board.pads) {
        if (!pin.drillMm || pin.keepUnusedInternal || pin.boardLevel || pin.isMechanical ||
            !verified.has(pin.sourceInstKey) || retained.has(pin.sourceInstKey)) continue;
        const at=pins.get(pin.sourceInstKey)?.get(pin.sourcePinKey) ?? -1;
        const def=pinDefs.get(pin.sourcePinKey) ?? -1;
        if (at<0 || def<0 || !u32(data,at+28)) continue;
        // +43 为整栈保留位，+50 为物理层数。放置脚、分支和栈必须都可唯一回查。
        const stack=stacks.get(u32(data,def+24)) ?? -1;
        const branch=u32(data,at+12), parent=branches.get(branch) ?? -1;
        if (stack<0 || data[stack+43]!==2 || data.readUInt16LE(stack+50)!==board.copperCount ||
            parent<0 || !nets.has(u32(data,parent+12))) continue;
        const hits=connected(at,28,branch);
        if (!hits?.size) continue;
        // 连接层是物理层号，底面局部槽反向映射一次。工艺、热槽和反焊盘不变。
        pin.layerGeometries=pin.layerGeometries.map(l=>{
          const lid=mirrored.has(pin.sourceInstKey) ? board.copperCount-1-l.layerIndex : l.layerIndex;
          return direct.has(lid) && !hits.has(lid) ? {...l,suppressRegular:true} : l;
        });
      }
    }
    // 同网岛内的热符号和空槽普通盘都需实例连接。仅修正已激活且有反焊盘的负片槽。
    for (const pin of board.pads) {
      if (!pin.drillMm || pin.boardLevel || !verified.has(pin.sourceInstKey) ||
          !pin.layerGeometries.some(l => l.thermalConnected || (l.emptyThermalSlot && l.regularRelief))) continue;
      const hits = connected(pins.get(pin.sourceInstKey)?.get(pin.sourcePinKey),pinOwner+4);
      if (!hits) continue;
      pin.layerGeometries = pin.layerGeometries.map(l => {
        const relief = l.thermal ? l.thermalConnected : l.emptyThermalSlot && l.regularRelief;
        if (!relief || !l.antipad || l.layerIndex < 0) return l;
        const lid = mirrored.has(pin.sourceInstKey) ? board.copperCount-1-l.layerIndex : l.layerIndex;
        return board.plotNegByLayer[lid] && !hits.has(lid)
          ? { ...l, regularRelief:false, thermalConnected:false, antipadActive:true } : l;
      });
    }
    return;
  }
  if (direct.size) {
    const nets = new Set(board.nets.map(n=>n.key));
    for (const via of board.vias) {
      const at = vias.get(via.sourceKey) ?? -1, stack = stacks.get(via.padKey) ?? -1;
      // 只认板级直接引用、完整普通栈和已登记的网络。保盘属性、放置实例与间接栈不在此分支。
      if (at < 0 || stack < 0 || protectedVias.has(via.sourceKey)) continue;
      // 16.6 修订 3 的 +36 直指栈，+43 为允许抑制，+50 是物理跨层数。
      // 混合孔跨的板只能逐孔确认，不能关闭整层开关或更改盲埋孔的端盘。
      if (rev3) {
        if (u32(data,at+36)!==via.padKey || data[stack+43]!==2 ||
            data.readUInt16LE(stack+50)!==board.copperCount ||
            via.layerFromIndex!==0 || via.layerToIndex!==board.copperCount-1) continue;
      } else if (u32(data,at+44) !== via.padKey || u32(data,at+28) || (data[at+3]! & 0x80) ||
          u32(data,stack+32) !== 1 || u32(data,stack+44) !== board.copperCount) continue;
      const branch = u32(data,at+12), parent = branches.get(branch) ?? -1;
      if (!branch || parent < 0 || !nets.has(u32(data,parent+12))) continue;
      const hits = connected(at,rev3 ? 32 : 40,branch);
      if (!hits?.size) continue;
      // 保留孔跨、两端和其它层槽。不能影响同栈其他实例或整层的 PIN 抑制。
      via.layerGeometries = via.layerGeometries.map(l => {
        const lid = l.layerIndex;
        return direct.has(lid) && lid > via.layerFromIndex && lid < via.layerToIndex && !hits.has(lid)
          ? { ...l, sizeXMm:0, sizeYMm:0 } : l;
      });
    }
  }
  if (!layers.size) return;
  const pinLayers = new Map<number,Set<number>>(), viaLayers = new Map<number,Set<number>>();
  for (const [i,pin] of board.pads.entries()) {
    if (!pin.drillMm || pin.keepUnusedInternal || retained.has(pin.sourceInstKey)) continue;
    // 无脚号机械孔、板级孔以及无法核实放置链的旧版引脚保留原槽。
    if (legacy && (pin.isMechanical || pin.boardLevel || !verified.has(pin.sourceInstKey))) continue;
    const hits = connected(pins.get(pin.sourceInstKey)?.get(pin.sourcePinKey),pinOwner+4);
    if (!hits) return;
    pinLayers.set(i,hits);
  }
  if (!legacy) for (const [i,via] of board.vias.entries()) {
    const at = vias.get(via.sourceKey);
    if (at === undefined || at < 0 || u32(data,at+44) !== via.padKey) return;
    if ((data[at+3]! & 0x80) && retained.has(u32(data,at+28))) continue;
    const hits = connected(at,40);
    if (!hits) return;
    viaLayers.set(i,hits);
  }
  // 只改实例副本。底面引脚的局部槽反向映射，过孔已经转换至物理层。
  for (const [i,hits] of pinLayers) {
    const pin = board.pads[i]!;
    pin.layerGeometries = pin.layerGeometries.map(l => {
      if (l.layerIndex < 0) return l;
      const lid = mirrored.has(pin.sourceInstKey) ? board.copperCount-1-l.layerIndex : l.layerIndex;
      return layers.has(lid) && !hits.has(lid) ? { ...l, suppressRegular:true } : l;
    });
  }
  // 热槽及避让槽不随普通铜环移除，钻孔跨度与两端铜环保持原状。
  for (const [i,hits] of viaLayers) {
    const via = board.vias[i]!;
    via.layerGeometries = via.layerGeometries.map(l => {
      const lid = l.layerIndex;
      return layers.has(lid) && lid > via.layerFromIndex && lid < via.layerToIndex && !hits.has(lid)
        ? { ...l, sizeXMm:0, sizeYMm:0 } : l;
    });
  }
  // 本层的成品槽已经逐实例确定，不能再次按整层抑制。
  for (const lid of layers) board.viaSuppressByLayer[lid] = false;
}
