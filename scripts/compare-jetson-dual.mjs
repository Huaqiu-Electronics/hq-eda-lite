#!/usr/bin/env node
/**
 * jetson 双路径 Gerber 对比（CLI hqpcbx + lite convertKicadPcbToHqpcbx）。
 * 之后的板级正确性测试应同时跑两条导入路径。
 *
 *   node scripts/compare-jetson-dual.mjs [--dpi 2540]
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const liteRoot = path.resolve(__dirname, "..");
const dpiArg = process.argv.indexOf("--dpi");
const dpi = dpiArg >= 0 ? Number(process.argv[dpiArg + 1]) : 2540;

const liteOut = path.join(liteRoot, "samples/out_bench/jetson-agx-thor-baseboard.lite");
const cliOut = path.join(liteRoot, "samples/out_bench/jetson-agx-thor-baseboard");

const py = `
from gerber_viewer import GerberParser, compare_gerbers, align_parsers_for_compare
from pathlib import Path
from datetime import datetime
DPI=${Number.isFinite(dpi) ? dpi : 2540}
THR=(25.4/DPI)**2*4
pix=(25.4/DPI)**2
baseK='/Users/xiejing/huaqiu/PCB_V5/temp-samples/kicad/jetson-agx-thor-baseboard/plots'
paths={
  'lite convertKicadPcbToHqpcbx': ${JSON.stringify(liteOut)},
  'CLI HQPCB_CLI': ${JSON.stringify(cliOut)},
}
pairs=[
 ('F.Cu','jetson-agx-thor-baseboard-F_Cu.gbr','CopperTop.GTL'),
 ('In1.Cu','jetson-agx-thor-baseboard-In1_Cu.gbr','CopperConductor2.G1'),
 ('In2.Cu','jetson-agx-thor-baseboard-In2_Cu.gbr','CopperConductor3.G2'),
 ('In3.Cu','jetson-agx-thor-baseboard-In3_Cu.gbr','CopperConductor4.G3'),
 ('In4.Cu','jetson-agx-thor-baseboard-In4_Cu.gbr','CopperConductor5.G4'),
 ('In5.Cu','jetson-agx-thor-baseboard-In5_Cu.gbr','CopperConductor6.G5'),
 ('In6.Cu','jetson-agx-thor-baseboard-In6_Cu.gbr','CopperConductor7.G6'),
 ('In7.Cu','jetson-agx-thor-baseboard-In7_Cu.gbr','CopperConductor8.G7'),
 ('In8.Cu','jetson-agx-thor-baseboard-In8_Cu.gbr','CopperConductor9.G8'),
 ('B.Cu','jetson-agx-thor-baseboard-B_Cu.gbr','CopperBottom.GBL'),
 ('F Mask','jetson-agx-thor-baseboard-F_Mask.gbr','Soldermask_Top.GBR'),
 ('B Mask','jetson-agx-thor-baseboard-B_Mask.gbr','Soldermask_Bottom.GBR'),
 ('F Silkscreen','jetson-agx-thor-baseboard-F_Silkscreen.gbr','SilkTop.GTO'),
 ('B Silkscreen','jetson-agx-thor-baseboard-B_Silkscreen.gbr','SilkBottom.GBO'),
]
reports=[]
all_ok=True
out=Path(baseK)/'compare_by_layer'; out.mkdir(exist_ok=True)
for tag, baseL in paths.items():
  rows=[]; fail=False
  print(f'=== {tag} ===', flush=True)
  for name,kf,lf in pairs:
    pa=GerberParser(f'{baseK}/{kf}'); pa.parse()
    pb=GerberParser(f'{baseL}/{lf}'); pb.parse()
    align_parsers_for_compare(pa,pb)
    regs,_,_,_,diff,_,sig,_=compare_gerbers(pa,pb,THR,DPI)
    sig_mm=float(sig)*pix; tot_mm=float(diff.sum())*pix
    big=sum(1 for r in regs if r.area_mm2>0.1)
    print(f'{name:14s} sig={sig_mm:10.4f} tot={tot_mm:10.4f} big={big}', flush=True)
    rows.append((name,lf,sig_mm,tot_mm,len(regs),big))
    if sig_mm>0.05: fail=True
    tag_dir = 'lite' if tag.startswith('lite') else 'v5'
    html_dir = out/tag_dir; html_dir.mkdir(exist_ok=True)
    safe=name.replace(' ','_').replace('.','_')
    html_path=str(html_dir/f'compare__{safe}.html')
    try:
      from gerber_viewer import generate_comparison_html
      generate_comparison_html(pa,pb,html_path,check_dpi=DPI)
      print(f'  html → {html_path}', flush=True)
    except Exception as e:
      print(f'  html FAIL {name}: {e}', flush=True)
  name = 'REPORT_lite.md' if tag.startswith('lite') else 'REPORT_cli.md'
  lines=['# jetson-agx-thor-baseboard Gerber 正确性对比报告','',
   f'- 生成时间: {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}',
   f'- 导入: **{tag}**',
   f'- 检查精度: **{DPI} DPI**',
   '- 要求: 每层显著差 sig ≤ 0.05 mm²','',
   '| 层 | export | 显著差 | 总差 | 区数 | >0.1mm²块 | HTML |','|---|---|---:|---:|---:|---:|---|']
  tag_dir = 'lite' if tag.startswith('lite') else 'v5'
  for n,lf,sig,tot,nr,big in rows:
    safe=n.replace(' ','_').replace('.','_')
    lines.append(f'| {n} | \`{lf}\` | {sig:.4f} | {tot:.4f} | {nr} | {big} | [html]({tag_dir}/compare__{safe}.html) |')
  lines += ['', '**结论: '+('未通过' if fail else '通过')+'**', '']
  text='\\n'.join(lines)
  (out/name).write_text(text)
  reports.append(text)
  print(tag, 'FAIL' if fail else 'PASS')
  if fail: all_ok=False
(out/'REPORT.md').write_text('# jetson 双路径对比\\n\\n' + '\\n'.join(reports))
print('ALL', 'PASS' if all_ok else 'FAIL')
raise SystemExit(0 if all_ok else 1)
`;

const r = spawnSync("uv", ["run", "python", "-c", py], {
  cwd: "/Users/xiejing/huaqiu/gerber_compare",
  stdio: "inherit",
  encoding: "utf8",
});
process.exit(r.status ?? 1);
