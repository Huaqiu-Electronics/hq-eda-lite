import type { MainModule } from "clipper2-wasm/dist/clipper2z";
import { readFile } from "node:fs/promises";
import { scanbeamModule } from "./clipperScanbeam";

/** 每个 Node 线程持有独立 WASM 实例；初始化失败可重试，调用方不拥有实例。 */
export class ClipperRuntime {
  private static module: MainModule | undefined;
  private static pending: Promise<void> | undefined;

  /** 在 HTTP 铺铜或工作线程入口等待；几何运算阶段仍保持同步事务合同。 */
  static async load(): Promise<void> {
    if (this.module) return;
    if (!this.pending) this.pending = Promise.resolve().then(async () => {
      const factory = require("clipper2-wasm");
      // npm 原件和发行目录始终保持不变。其他版本、布局或不支持的运行时使用库默认加载器。
      if (process.env.HQPCB_CLIPPER_STOCK !== "1") {
        try {
          const wasmBinary = scanbeamModule(await readFile(require.resolve("clipper2-wasm/dist/umd/clipper2z.wasm")));
          if (wasmBinary) {
            this.module = await factory({ wasmBinary });
            return;
          }
        } catch { /* 特定构建不可用时交给默认加载器。执行阶段的错误仍正常上抛。 */ }
      }
      this.module = await factory();
    }).catch(error => { this.pending = undefined; throw error; });
    return this.pending;
  }

  /** 仅在 load 完成后借用模块；禁止将 Embind 对象跨线程传递。 */
  static get(): MainModule {
    if (!this.module) throw new Error("copper.wasm_not_ready: await ClipperRuntime.load()");
    return this.module;
  }
}
