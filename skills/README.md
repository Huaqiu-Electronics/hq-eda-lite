# hqpcb-lite skills

给 AI / Agent 用的操作手册。源码在 `lite/skills/`；`npm run build` 经 `scripts/copy-runtime-assets.mjs` 拷到 `dist/skills/`。

| 目录 | 用途 |
|------|------|
| [hqpcb-lite-service](hqpcb-lite-service/SKILL.md) | 启动、端口、关闭、Swagger / OpenAPI |
| [hqpcb-lite-hqpcbx](hqpcb-lite-hqpcbx/SKILL.md) | `.hqpcbx` 格式、样例、Python 验证器、数据表 |
| [hqpcb-lite-session-view](hqpcb-lite-session-view/SKILL.md) | 会话管理、pcbview/schview、HTML 预览 |
| [hqpcb-lite-pcb-api](hqpcb-lite-pcb-api/SKILL.md) | PCB 基础 REST（curl） |
| [hqpcb-lite-sch-api](hqpcb-lite-sch-api/SKILL.md) | Sch 基础 REST（curl） |
| [hqpcb-lite-export](hqpcb-lite-export/SKILL.md) | 文档转换、Gerber、PNG |
| [hqpcb-lite-python](hqpcb-lite-python/SKILL.md) | Python `HqpcbLiteClient` 调用 REST |
| [hqpcb-lite-cli](hqpcb-lite-cli/SKILL.md) | CLI：AD/KiCad → hqpcbx / HTML / PNG / Gerber（离线） |
| [hqpcb-lite-cli-altium-html](hqpcb-lite-cli-altium-html/SKILL.md) | （已弃用）重定向到 `hqpcb-lite-cli` |

路径约定：命令默认在仓库 `lite/` 下执行；仅带 `dist/` 运行时，把 `samples/` 换成绝对路径（samples **不进** dist）。  
Python 客户端在 `client/`（`requirements.txt` + `python/hqpcb_lite`），build → **`dist/client/`**。  
捆绑字体：`assets/fonts/`、`fonts/` → **`dist/assets/`**、**`dist/fonts/`**。  
Python 示例优先读 `hqpcb-lite-python`；HTTP 契约细节读对应 curl skill 或 `/swagger`。
