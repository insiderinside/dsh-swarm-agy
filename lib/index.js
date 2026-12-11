import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Schema from '@deepseek-ai/schemastery';
import {
  getEarlierMessages, getFrameData, getMemberDetail, getRawFiles, getSwarmData, listAvailableSwarms,
} from '../board/backend.mjs';
import { pageHtml as sidecarPage, routes as sidecarRoutes } from '../board/sidecar_main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOARD_DIR = join(__dirname, '..', 'board');

export const name = 'dsh-swarm-agy';
export const inject = ['webServer', 'configEditor'];
export const Config = Schema.object({
  overview: Schema.boolean().default(true).description('Show built-in Overview tab'),
  graph: Schema.boolean().default(true).description('Show Graph and Replay tab'),
  raw: Schema.boolean().default(true).description('Show Raw inspector tab'),
});

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/preload.js': ['preload.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/hive.css': ['hive.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/hive.js': ['hive.js', 'application/javascript; charset=utf-8'],
  '/narrator_bootstrap.js': ['narrator_bootstrap.js', 'text/plain; charset=utf-8'],
  '/gif.js': ['gif.js', 'application/javascript; charset=utf-8'],
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const staticCache = new Map(); // file -> { key, content }

function parseHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return '';
  try {
    let hostname = new URL(`http://${raw}`).hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
      hostname = hostname.slice(1, -1);
    }
    return hostname;
  } catch {
    return '';
  }
}

export function isTrustedRequest(req, ctx) {
  const rawHost = parseHostHeader(req?.headers?.host);
  if (!rawHost) return false;
  if (LOOPBACK_HOSTS.has(rawHost)) return true;
  try {
    const trusted = ctx?.root?.webStartup?.trustedHosts ?? ctx?.root?.webRuntime?.trustedHosts ?? [];
    return Array.isArray(trusted) && trusted.some((h) => String(h).toLowerCase() === rawHost);
  } catch {
    return false;
  }
}

function readStaticCached(file) {
  const filePath = join(BOARD_DIR, file);
  const s = statSync(filePath);
  const key = `${s.mtimeMs}:${s.size}`;
  const hit = staticCache.get(file);
  if (hit && hit.key === key) return hit.content;
  const content = readFileSync(filePath);
  staticCache.set(file, { key, content });
  return content;
}

function send(res, status, contentType, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(data));
}

export function apply(ctx, config) {
  const tabs = { overview: config.overview !== false, graph: config.graph !== false, raw: config.raw !== false };
  ctx.effect(() => {
    return ctx.webServer.register({
      kind: 'prefix',
      path: '/swarm-agy',
      handler: async (req, res) => {
        if (!isTrustedRequest(req, ctx)) {
          sendJson(res, 403, { error: 'forbidden' });
          return;
        }
        const url = new URL(req.url ?? '/swarm-agy/', 'http://dsh.internal');
        let sub = url.pathname.slice('/swarm-agy'.length);
        if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && sub === '/api/settings')) {
          sendJson(res, 405, { error: 'method not allowed' });
          return;
        }
        if (sub === '') {
          res.writeHead(302, { Location: '/swarm-agy/' + url.search });
          res.end();
          return;
        }

        if (sub.startsWith('/api/')) {
          try {
            if (sub === '/api/settings') {
              if (req.method === 'GET') {
                sendJson(res, 200, { ok: true, tabs });
                return;
              }
              if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return; }
              const origin = req.headers.origin;
              if (origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
                sendJson(res, 403, { error: 'invalid origin' });
                return;
              }
              if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
                sendJson(res, 415, { error: 'expected JSON' });
                return;
              }
              let raw = '';
              for await (const chunk of req) {
                raw += chunk;
                if (raw.length > 1024) { sendJson(res, 413, { error: 'too large' }); return; }
              }
              let next;
              try { next = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
              if (!next || !['overview', 'graph', 'raw'].includes(next.key) || typeof next.value !== 'boolean') {
                sendJson(res, 400, { error: 'invalid setting' });
                return;
              }
              await ctx.configEditor.edit(ctx.fiber.entry, current => ({ ...current, [next.key]: next.value }));
              sendJson(res, 200, { ok: true });
              return;
            }
            if (sub === '/api/swarms') {
              sendJson(res, 200, { ok: true, swarms: listAvailableSwarms() });
              return;
            }

            // The original sidecar handlers own /api/swarm*, /api/frame and the
            // static JS/CSS routes, so behaviour (delta, tail, paging, frames)
            // is byte-identical to Antigravity's swarm_board.
            const sidecarHandler = sidecarRoutes.get(sub);
            if (sidecarHandler) {
              let data = Object.fromEntries(url.searchParams.entries());
              if (!data.conversationId) data.conversationId = 'auto';
              const out = sidecarHandler(data);
              if (out && typeof out === 'object' && typeof out.body !== 'undefined' && typeof out.contentType === 'string') {
                send(res, out.status || 200, out.contentType, out.body, out.headers || {});
                return;
              }
              sendJson(res, 200, out);
              return;
            }

            if (sub === '/api/member') {
              const query = Object.fromEntries(url.searchParams.entries());
              sendJson(res, 200, getMemberDetail(query));
              return;
            }

            sendJson(res, 404, { ok: false, error: 'not found' });
            return;
          } catch (err) {
            sendJson(res, 500, { ok: false, error: err?.message || 'internal error' });
            return;
          }
        }

        const entry = STATIC_FILES[sub];
        if (entry) {
          const [file, type] = entry;
          try {
            let content = readStaticCached(file);
            // The sidecar's index.html uses root-absolute asset paths (/app.js);
            // under DSH the pane is served from /swarm-agy/, so rewrite them.
            if (file === 'index.html') {
              content = String(content).replace(/(src|href)="\/(?!\/)/g, '$1="./');
            }
            send(res, 200, type, content);
          } catch {
            send(res, 404, 'text/plain; charset=utf-8', 'not found');
          }
          return;
        }

        send(res, 404, 'text/plain; charset=utf-8', 'not found');
      },
    });
  }, 'dsh-swarm-agy: /swarm-agy routes');
}
