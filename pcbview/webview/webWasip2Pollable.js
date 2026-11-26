/**
 * M6：补齐浏览器 preview2-shim 缺失的 pollable.block / subscribeDuration，
 * 使 witbridge Guest 的 time.Sleep / poll 能与 SAB WAKE + inbox 泵送协作。
 */

/**
 * @param {object} opts
 * @param {() => Int32Array | null} opts.getI32
 * @param {number} opts.wakeIndex SAB Int32 下标（与 Worker OFF.WAKE 一致）
 * @param {() => void} opts.onSlice 每片等待前后回调（泵 inbox）
 * @param {() => boolean} opts.isStopping
 */
export function patchWasiClocksForSab(wasiImports, opts) {
  const key = Object.keys(wasiImports).find((k) => k.startsWith('wasi:clocks/monotonic-clock'))
  if (!key) return

  const mono = wasiImports[key]
  const ioKey = Object.keys(wasiImports).find((k) => k.startsWith('wasi:io/poll'))
  const PollableBase = ioKey && wasiImports[ioKey] && wasiImports[ioKey].Pollable

  class SabPollable {
    /**
     * @param {bigint|number} durationNs
     */
    constructor(durationNs) {
      const ms = Math.max(0, Number(durationNs) / 1e6)
      this._deadline = performance.now() + ms
    }
    ready() {
      return performance.now() >= this._deadline || (opts.isStopping && opts.isStopping())
    }
    block() {
      while (!this.ready()) {
        if (opts.onSlice) opts.onSlice()
        const i32 = opts.getI32 && opts.getI32()
        if (i32) {
          const wake = Atomics.load(i32, opts.wakeIndex)
          const left = Math.max(1, Math.min(10, Math.ceil(this._deadline - performance.now())))
          Atomics.wait(i32, opts.wakeIndex, wake, left)
        } else {
          // 无 SAB 时让出事件环（极端兜底）。
          const t0 = performance.now()
          while (performance.now() - t0 < 5 && !this.ready()) {
            /* spin briefly */
          }
        }
        if (opts.onSlice) opts.onSlice()
      }
    }
  }

  // 若 shim 导出了 Pollable 类，挂上 ready/block（jco 会 Object.create(Pollable.prototype)）。
  if (PollableBase && PollableBase.prototype) {
    if (typeof PollableBase.prototype.block !== 'function') {
      PollableBase.prototype.block = function block() {
        if (typeof this.ready === 'function' && this.ready()) return
        const fake = new SabPollable(10e6) // 10ms 片
        fake._deadline = this._deadline != null ? this._deadline : performance.now() + 10
        fake.block()
      }
    }
    if (typeof PollableBase.prototype.ready !== 'function') {
      PollableBase.prototype.ready = function ready() {
        return this._deadline != null ? performance.now() >= this._deadline : true
      }
    }
  }

  wasiImports[key] = Object.assign({}, mono, {
    resolution() {
      // 用 1000000n：esbuild 对 1e6n 字面量解析失败（Export HTML Worker 打包）。
      return typeof mono.resolution === 'function' ? mono.resolution() : 1000000n
    },
    now() {
      return typeof mono.now === 'function' ? mono.now() : BigInt(Math.floor(performance.now() * 1e6))
    },
    subscribeDuration(duration) {
      const p = new SabPollable(duration)
      if (PollableBase) {
        const rsc = Object.create(PollableBase.prototype)
        rsc._deadline = p._deadline
        rsc.block = () => p.block()
        rsc.ready = () => p.ready()
        return rsc
      }
      return p
    },
    subscribeInstant(instant) {
      const now = typeof mono.now === 'function' ? mono.now() : BigInt(Math.floor(performance.now() * 1e6))
      const inst = BigInt(instant)
      if (inst <= now) return this.subscribeDuration(0n)
      return this.subscribeDuration(inst - now)
    },
  })
}
