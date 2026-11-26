/**
 * SSE hub：hello / heartbeat / scene.patch / scene.reload / session.closed。
 */
"use strict";

class SseHub {
  constructor() {
    /** @type {Set<import('http').ServerResponse>} */
    this.clients = new Set();
  }

  /** @param {import('http').ServerResponse} res */
  add(res) {
    this.clients.add(res);
  }

  /** @param {import('http').ServerResponse} res */
  remove(res) {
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
  broadcast(event, payload) {
    const data = JSON.stringify(payload);
    const frame = "event: " + event + "\ndata: " + data + "\n\n";
    for (const res of this.clients) {
      try {
        res.write(frame);
      } catch (_) {}
    }
  }
}

module.exports = { SseHub };
