import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { convertKicadForGerber } from "../src/kicad/convert";

// 原生 custom 的完整边界比锚区大。窄颈宽 0.04 mm，内缩后两侧和中心锚盘分成三岛。
const square = [[-1,-1],[1,-1],[1,1],[-1,1]];
const neck = [[-1,-1],[-0.2,-1],[-0.2,-0.02],[0.2,-0.02],[0.2,-1],[1,-1],
  [1,1],[0.2,1],[0.2,0.02],[-0.2,0.02],[-0.2,1],[-1,1]];
function custom(n: number, margin: number, pts = square) {
  return `(pad "${n}" smd custom (at ${n * 4} 0) (size 0.1 0.1)
    (layers "F.Cu" "F.Mask" "F.Paste") (solder_mask_margin ${margin})
    (options (clearance outline) (anchor rect))
    (primitives (gr_poly (pts ${pts.map(([x,y]) => `(xy ${x} ${y})`).join(" ")})
      (width 0) (fill yes))))`;
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  for (const [minWidth, error, outside] of [[0.1, 0.002, 2000], [0.1, 0, 5000], [0, 0.002, 0]] as const) {
    test(`KiCad ${mode} custom 阻焊桥宽 ${minWidth} 工程弧差 ${error || "缺省"}`, {
      skip: mode === "v5" && !cli,
    }, t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-custom-mask-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const pcb = path.join(dir, "m.kicad_pcb"), hq = path.join(dir, "m.hqpcbx");
      if (error) fs.writeFileSync(path.join(dir, "m.kicad_pro"), JSON.stringify({
        board: { design_settings: { rules: { max_error: error } } },
      }));
      // 倒角矩形在扫描时也展开为多边形，其阻焊不受 custom 外侧误差影响。
      const margins = minWidth ? [0, 0.04, -0.03] : [0, 0.04];
      fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator "pcbnew")
        (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (1 "F.Mask" user) (3 "F.Paste" user))
        (setup (solder_mask_min_width ${minWidth})) (net 0 "")
        (footprint "Test" (layer "F.Cu") (at 10 10)
          ${margins.map((m,i) => custom(i+1,m)).join("\n")}
          (pad "4" smd roundrect (at 16 0) (size 3 3) (layers "F.Cu" "F.Mask")
            (roundrect_rratio 0) (chamfer_ratio 0.2) (chamfer top_left))
          ${minWidth ? custom(5, -0.032, neck) : ""}))`);
      if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq, "--no-refill-zones"], { timeout: 90000 });
      else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq, refillZones: false });
      const p = loadProject(hq);
      const geoms = p.rows("pad_geometry");
      const masks = geoms.filter(g => Number(g.layer_id) === 1000);
      // 导入只写正式轮廓，重新打开项目后仍应能从独立段表还原全部开窗。
      assert.ok(masks.every(g => !g.raw_geom_json && !g.fill_options_json));
      // 工程误差按单侧半径计算，直径方向两侧各增加一次。
      const widths = margins.map(m => 2000000 + 2 * (Math.round(1e6*m) + outside));
      if (minWidth) widths.push(2000000 + 2 * (-32000 + outside));
      assert.deepEqual(masks.map(g => Number(g.width_mm)).sort(), [...widths,3000000].sort());
      // 核对落库的线段而非只检查包围框。保留铜和锡膏的源轮廓。
      const segments = (gid: string) => {
        const ids = new Set(p.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === gid).map(c => c.id));
        return p.rows("pad_geometry_contour_segment").filter(s => ids.has(s.contour_id));
      };
      for (const g of masks) {
        const xs = segments(g.id).map(s => Number(s.x1));
        assert.equal(Math.max(...xs) - Math.min(...xs), Number(g.width_mm));
      }
      for (const lid of [0, 1002]) {
        const layer = geoms.filter(g => Number(g.layer_id) === lid);
        assert.ok(layer.length > 0);
        for (const g of layer) {
          const xs = segments(g.id).map(s => Number(s.x1));
          assert.equal(Math.max(...xs), Number(g.width_mm) === 3000000 ? 1500000 : 1000000);
        }
      }
      if (minWidth) {
        const split = masks.find(g => Number(g.width_mm) === widths.at(-1))!;
        // 有向边与其回边相消，锚盘两侧的窄颈消失，三个岛各自保留。
        const inside = (x: number) => segments(split.id).reduce((w,s) => {
          const [x1,y1,x2,y2] = [s.x1,s.y1,s.x2,s.y2].map(Number);
          if ((y1 > 0) === (y2 > 0) || x1 - y1 * (x2-x1)/(y2-y1) <= x) return w;
          return w + Math.sign(y2-y1);
        }, 0) !== 0;
        assert.deepEqual([-500000,-125000,0,125000,500000].map(inside), [true,false,true,false,true]);
      }
    });
  }
}
