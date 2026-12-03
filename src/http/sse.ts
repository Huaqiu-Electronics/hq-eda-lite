/**
 * SSE hub：hello / heartbeat / scene.patch / scene.reload / session.closed。
 */
class SseHub {
  clients: Set<import("http").ServerResponse>;

  readonly patchClients = new Set<import("http").ServerResponse>();

  private readonly waitingForDrain = new WeakSet<import("http").ServerResponse>();

  constructor() {
    this.clients = new Set();
  }

  /** @param {import('http').ServerResponse} res */
  add(res, patches = false) {
    if (patches) this.patchClients.add(res);
    this.clients.add(res);
  }

  /** @param {import('http').ServerResponse} res */
  remove(res) {
    this.patchClients.delete(res);
    this.clients.delete(res);
  }

  /**
   * @param {import('http').ServerResponse} res
   * @param {string} event
   * @param {any} payload
   */
  sendOne(res, event, payload) {
    const data = JSON.stringify(payload);
    res.write("event: " + event + "\ndata: " + data + "\n\n");
  }

  /**
   * @param {string} event
   * @param {any} payload
   */
  broadcast(event, payload, audience?: "patch" | "legacy") {
    const data = JSON.stringify(payload);
    const frame = "event: " + event + "\ndata: " + data + "\n\n";
    for (const res of this.clients) {
      if (audience && (audience === "patch") !== this.patchClients.has(res)) continue;
      if (audience === "patch" && res.writableNeedDrain) {
        // Bound the queue for a slow viewer. A single snapshot catches up after drain.
        if (!this.waitingForDrain.has(res)) {
          this.waitingForDrain.add(res);
          res.once("drain", () => {
            this.waitingForDrain.delete(res);
            if (this.clients.has(res)) this.sendOne(res, "scene.reload", { reason: "viewer.backpressure" });
          });
        }
        continue;
      }
      try {
        res.write(frame);
      } catch (_) {}
    }
  }
}

export { SseHub };
