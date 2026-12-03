// HTTP 服务：顾客授权/撤回、店员登记回访申请、复核人员独立取件与续领、网关补传入账。
// 所有操作都执行真实状态迁移并写审计日志；没有“编辑日志冒充完成”的入口。

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { audit, createStore, fail } from './store.mjs';
import { giveConsent, withdrawConsent } from './consent.mjs';
import { pendingStopIntervals, pushConfig } from './profiles.mjs';
import { registerRequest } from './requests.mjs';
import { claimSegment, confirmClaim, resumeRequest } from './deliveries.mjs';
import { requestStatus, segmentProvenance } from './status.mjs';
import { ingestEnvelope } from './ingest.mjs';

const STATUS_BY_CODE = {
  ROLE_FORBIDDEN: 403,
  SESSION_UNKNOWN: 404,
  REQUEST_UNKNOWN: 404,
  SEGMENT_UNKNOWN: 404,
  CREDENTIAL_UNKNOWN: 404,
  ROUTE_UNKNOWN: 404,
};

function requireRole(actor, ...roles) {
  if (!roles.includes(actor.role)) throw fail('ROLE_FORBIDDEN', `角色 ${actor.role} 无权执行此操作`);
}

export function createApp(store) {
  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const rx = new RegExp('^' + pattern.replace(/:[^/]+/g, m => {
      keys.push(m.slice(1));
      return '([^/]+)';
    }) + '$');
    routes.push({ method, rx, keys, handler });
  };

  const atOf = (req, body) => {
    const raw = body?.atMs ?? (req ? new URL(req.url, 'http://localhost').searchParams.get('atMs') : null);
    const at = raw === null || raw === undefined ? store.nowMs : Number(raw);
    if (!Number.isSafeInteger(at) || at < 0) throw fail('AT_INVALID', '时间必须是场景基准后的非负毫秒整数');
    store.nowMs = Math.max(store.nowMs, at);
    return at;
  };

  route('GET', '/health', async () => ({ ok: true, nowMs: store.nowMs }));

  route('POST', '/sessions', async ({ body, actor }) => {
    requireRole(actor, 'sales', 'system');
    if (!body?.id) throw fail('SESSION_INVALID', '会话标识不能为空');
    if (store.sessions.has(body.id)) throw fail('SESSION_EXISTS', `会话 ${body.id} 已登记`);
    store.sessions.set(body.id, { id: body.id, driver: body.driver ?? null, vehicle: body.vehicle ?? null, scheduled: body.scheduled ?? null });
    audit(store, atOf(null, body), actor.id, 'session.registered', `session:${body.id}`, { driver: body.driver, vehicle: body.vehicle });
    return { id: body.id };
  });

  route('POST', '/sessions/:id/consents', async ({ params, body, actor }) => {
    requireRole(actor, 'customer');
    giveConsent(store, { session: params.id, purpose: body.purpose, channels: body.channels, atMs: atOf(null, body), actor: actor.id });
    return { ok: true };
  });

  route('POST', '/sessions/:id/withdrawals', async ({ params, body, actor }) => {
    requireRole(actor, 'customer');
    return withdrawConsent(store, { session: params.id, purpose: body.purpose, channels: body.channels, atMs: atOf(null, body), actor: actor.id });
  });

  route('GET', '/sessions/:id/pending-stop', async ({ params }) => ({
    session: params.id,
    intervals: pendingStopIntervals(store, params.id),
  }));

  route('POST', '/devices/:id/config', async ({ params, body, actor }) => {
    requireRole(actor, 'technician');
    pushConfig(store, { terminal: params.id, session: body.session, profile: body.profile, channels: body.channels, atMs: atOf(null, body), actor: actor.id });
    return { ok: true, note: '已记录下发意图；通道实际停止以车端配置回执为据' };
  });

  route('POST', '/ingest', async ({ body, actor }) => {
    requireRole(actor, 'gateway');
    if (!Array.isArray(body?.envelopes)) throw fail('INGEST_INVALID', ' envelopes 必须是数组');
    const results = body.envelopes.map(envelope => ingestEnvelope(store, envelope));
    for (const envelope of body.envelopes) store.nowMs = Math.max(store.nowMs, envelope.receivedAtMs);
    return { ingested: results.length, results };
  });

  route('POST', '/requests', async ({ body, actor }) => {
    const request = registerRequest(store, { ...body, atMs: atOf(null, body) }, actor);
    return request;
  });

  route('GET', '/requests/:id/status', async ({ req, params }) => requestStatus(store, params.id, atOf(req)));

  route('GET', '/requests/:id/offerings', async ({ req, params }) => {
    const status = requestStatus(store, params.id, atOf(req));
    return { request: params.id, stillAllowed: status.stillAllowed, waitingReopen: status.waitingReopen };
  });

  route('POST', '/requests/:id/claims', async ({ params, body, actor }) =>
    claimSegment(store, { requestId: params.id, frameId: body.frameId, atMs: atOf(null, body), actor }));

  route('POST', '/claims/:token/confirm', async ({ params, body, actor }) =>
    confirmClaim(store, { token: params.token, receivedBytes: body.receivedBytes, atMs: atOf(null, body), actor }));

  route('POST', '/requests/:id/resume', async ({ params, body, actor }) => {
    const atMs = atOf(null, body);
    const result = resumeRequest(store, { requestId: params.id, lastKnownBytes: body?.lastKnownBytes ?? null, atMs, actor: actor.id });
    return { ...result, status: requestStatus(store, params.id, atMs) };
  });

  route('GET', '/segments/:frameId/provenance', async ({ req, params }) => segmentProvenance(store, params.frameId, atOf(req)));

  route('GET', '/audit', async () => ({ entries: store.audit }));

  return createServer(async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload, null, 2) + '\n');
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const found = routes.find(r => r.method === req.method && r.rx.test(url.pathname));
      if (!found) return send(404, { error: { code: 'ROUTE_UNKNOWN', message: '接口不存在' } });
      const match = url.pathname.match(found.rx);
      const params = Object.fromEntries(found.keys.map((k, i) => [k, decodeURIComponent(match[i + 1])]));
      const actor = {
        id: req.headers['x-actor-id'] ?? 'anonymous',
        role: req.headers['x-actor-role'] ?? 'anonymous',
      };
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const result = await found.handler({ req, params, body, actor });
      send(200, result ?? { ok: true });
    } catch (error) {
      send(STATUS_BY_CODE[error.code] ?? (error.code ? 422 : 500), {
        error: { code: error.code ?? 'INTERNAL', message: error.message },
      });
    }
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(fail('BODY_INVALID', '请求体必须是 JSON'));
      }
    });
    req.on('error', reject);
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const flag = name => {
    const index = process.argv.indexOf(name);
    return index === -1 ? null : process.argv[index + 1];
  };
  const port = Number(flag('--port') ?? process.env.PORT ?? 8080);
  const profiles = JSON.parse(readFileSync(new URL('../fixtures/profiles.json', import.meta.url), 'utf8'));
  const store = createStore({
    protocol: profiles.permissions,
    terminals: { [profiles.terminal.id]: profiles.terminal },
    sessions: profiles.sessions,
  });
  createApp(store).listen(port, () => {
    process.stdout.write(`证据交付服务已启动：http://127.0.0.1:${port}\n`);
  });
}
