/**
 * Minimal stand-in for Antigravity's `sidecar_sdk`, so the original
 * swarm_board `main.mjs` runs unmodified under DSH.
 *
 * Only the surface main.mjs touches is implemented:
 *   const app = new SidecarApp()
 *   app.page(path, () => html)
 *   app.api(path, handler, 'GET')
 *   app.config.conversationId
 *   app.run()                      // no-op under DSH
 *
 * `routes()` hands the registered handlers to the DSH plugin router, which
 * passes the query string as a plain object and turns the return value into a
 * JSON (or Response) reply.
 */

export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.contentType = init.contentType ?? 'text/plain; charset=utf-8';
    this.headers = init.headers ?? {};
  }
}

export class SidecarApp {
  constructor() {
    this.config = { conversationId: process.env.SWARM_CONVERSATION_ID || '' };
    this.pages = new Map();
    this.apis = new Map();
  }

  page(path, fn) {
    this.pages.set(path, fn);
  }

  api(path, fn) {
    this.apis.set(path, fn);
  }

  run() {}

  /** path -> handler, for the plugin router. */
  routes() {
    return this.apis;
  }

  pageAt(path) {
    return this.pages.get(path);
  }
}