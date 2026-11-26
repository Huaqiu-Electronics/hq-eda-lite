/**
 * 浏览器 Guest host op 队列（可选 pull/reply；独立模式下主路径走 hostOps）。
 */
type HostJob = {
  id: string;
  op: string;
  args: unknown;
  createdAt: number;
  resolve: (v: { ok: boolean; result: string; error: string }) => void;
  reject: (e: unknown) => void;
};

class HostBridge {
  pending: HostJob[];
  byId: Map<string, HostJob>;
  seq: number;
  waiters: Array<() => void>;

  constructor() {
    this.pending = [];
    this.byId = new Map();
    this.seq = 0;
    this.waiters = [];
  }

  /**
   * @param {string} op
   * @param {any} args
   * @returns {{id:string, promise:Promise<{ok:boolean,result:string,error:string}>}}
   */
  enqueue(op, args) {
    this.seq += 1;
    const id = "h" + this.seq;
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const job = {
      id,
      op: String(op || ""),
      args: args == null ? {} : args,
      createdAt: Date.now(),
      resolve,
      reject,
    };
    this.pending.push(job);
    this.byId.set(id, job);
    for (const w of this.waiters.splice(0)) {
      try {
        w();
      } catch (_) {}
    }
    return { id, promise };
  }

  /**
   * @param {number} waitMs
   * @returns {Promise<null|{id:string,op:string,args:any}>}
   */
  pull(waitMs) {
    const wait = Math.max(0, waitMs | 0);
    if (this.pending.length > 0) {
      const j = this.pending.shift();
      return Promise.resolve({ id: j.id, op: j.op, args: j.args });
    }
    if (wait <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(wake);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, wait);
      const wake = () => {
        clearTimeout(timer);
        if (this.pending.length > 0) {
          const j = this.pending.shift();
          resolve({ id: j.id, op: j.op, args: j.args });
        } else {
          resolve(null);
        }
      };
      this.waiters.push(wake);
    });
  }

  /**
   * @param {string} id
   * @param {{ok:boolean,result?:string,error?:string}} rep
   * @returns {boolean}
   */
  complete(id, rep) {
    const j = this.byId.get(id);
    if (!j) return false;
    this.byId.delete(id);
    j.resolve({
      ok: !!rep.ok,
      result: rep.result != null ? String(rep.result) : "",
      error: rep.error != null ? String(rep.error) : "",
    });
    return true;
  }

  /** @param {number} maxAgeMs */
  dropExpired(maxAgeMs) {
    const now = Date.now();
    const alive = [];
    for (const j of this.pending) {
      if (now - j.createdAt > maxAgeMs) {
        this.byId.delete(j.id);
        j.resolve({ ok: false, result: "", error: "host bridge timeout (queued)" });
      } else {
        alive.push(j);
      }
    }
    this.pending = alive;
  }
}

export { HostBridge };
