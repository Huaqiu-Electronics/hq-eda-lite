import type { MainModule } from "clipper2-wasm/dist/clipper2z";

/** 每个 Node 线程持有独立 WASM 实例；初始化失败可重试，调用方不拥有实例。 */
export class ClipperRuntime {
  private static module: MainModule | undefined;
  private static pending: Promise<void> | undefined;

  /** 在 HTTP 铺铜或工作线程入口等待；几何运算阶段仍保持同步事务合同。 */
  static async load(): Promise<void> {
    if (this.module) return;
    if (!this.pending) this.pending = Promise.resolve().then(async () => {
      const factory = require("clipper2-wasm");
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
