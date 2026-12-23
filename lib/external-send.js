/**
 * 外部代发入口（2026-12-02，问题②）。
 *
 * 背景：`scripts\desktop-qq-send.ps1` 一直直接 POST SnowLuma 的 OneBot HTTP（3003），
 * 不经过枢纽——脚本发出去的话**不进 hub 时间线**，事后 `onebot_timeline` 查不到，
 * 我下一轮也不知道自己"发过这句"。日记那条链（宿主 `target:"new"` 会话）没有 `onebot_*` 工具，
 * 只能用它，所以这不是脚本习惯问题。
 *
 * 做法：在宿主 webServer 上开一个同源精确路径（形状照 `lib/persona/route.js`）：
 *
 *   POST /onebot-hub/send
 *   {
 *     "sessionKey": "private:791625996",   // 或 group_id / user_id 二选一
 *     "text": "老大，吃饭了",
 *     "images": ["C:\\path\\a.png"],       // 可选；只允许放在白名单目录里
 *     "quote_message_id": "…",            // 可选
 *     "requestId": "…",                   // 可选；重试去重用
 *     "dryRun": false,                    // true = 只回要发的帧，不发
 *     "source": "desktop-qq-send",        // 记账用
 *     "originSessionId": "session-…",     // 可选；仅 replyRoute:true 时有效（只做私聊）
 *     "replyRoute": true                  // 显式开关；成功有 message_id 才记「QQ 消息 → 源会话」
 *   }
 *   → { ok, sessionKey, status, sentCount, total, message_id, retcode, ts }
 *
 * 三条硬边界（评审过的）：
 *  1. **只读拒**：`shadow` 预设下 hub 一个字节都不该发；
 *  2. **白名单**：目标会话必须在 `agent.groups` / `agent.privates` 里（或 `externalSend.allow` 显式列）；
 *     这个口子等于"以知理身份说话"，不能对任意群开放；
 *  3. **`images` 只能读白名单目录**：否则等于"任意本地文件发到 QQ"。
 *
 * 发送本身**复用 `mind.deliver`**（`{ external: true }`）：只读闸、逐条间隔、失败即停、
 * 时间线 `hub-out` 记账、`message_id` 回填全都同一条链——不自己再造一套。
 * 外部代发在时间线上带 `refs.external`，`Mind.#lastSendAt` 会据此排除（别把脚本发的当成"我上次发言"）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizeOriginSessionId } from './session-reply-bridge.js';

/** 宿主 webServer 上的同源路径（与 `/onebot-hub/persona` 同一套注册形状）。 */
export const EXTERNAL_SEND_PATH = '/onebot-hub/send';

/** 请求体上限：正文 4K 字 + 若干图片路径，256KB 足够。 */
export const MAX_BODY_BYTES = 256 * 1024;

/** 单条文字上限（QQ 侧再长会被实现端截断，宁可在入口说清楚）。 */
const MAX_TEXT = 4096;

/** 已处理的 requestId 保留条数（内存环，重启即忘——够挡住"超时重试"这种秒级重复）。 */
const SENT_ID_KEEP = 200;

/** 读请求体（`webServer` 给的是原生 IncomingMessage）。 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`请求体超过 ${Math.round(limit / 1024)}KB`));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const clip = (v) => String(v ?? '').slice(0, 200);

/** `group:123` / `private:456` → `{ type, id, sessionKey }`；认不出给 null。 */
export function parseTarget({ sessionKey, group_id, user_id } = {}) {
  const raw = String(sessionKey ?? '').trim();
  if (raw) {
    const m = /^(group|private):(-?\d+)$/.exec(raw);
    if (!m) return null;
    return { type: m[1], id: m[2], sessionKey: raw };
  }
  const gid = String(group_id ?? '').trim();
  const uid = String(user_id ?? '').trim();
  if (/^-?\d+$/.test(gid)) return { type: 'group', id: gid, sessionKey: `group:${gid}` };
  if (/^-?\d+$/.test(uid)) return { type: 'private', id: uid, sessionKey: `private:${uid}` };
  return null;
}

/** 目标会话在不在白名单里（与 `mind`/`sessionOverrideOf` 同一份配置）。 */
export function targetAllowed(hub, target) {
  if (!target) return false;
  const cfg = hub?.config ?? {};
  const list = target.type === 'group' ? cfg.agentGroups : cfg.agentPrivates;
  if (list && Object.prototype.hasOwnProperty.call(list, target.id)) return true;
  const allow = Array.isArray(cfg.externalSendAllow) ? cfg.externalSendAllow : [];
  return allow.map(String).includes(target.sessionKey);
}

/** `images` 只允许落在白名单目录里（防"任意本地文件发到 QQ"）。 */
export function allowedPath(hub, file) {
  const raw = String(file ?? '').trim();
  if (!raw) return { ok: false, note: '空路径' };
  if (/^https?:\/\//i.test(raw) || raw.startsWith('base64://')) return { ok: true, value: raw };
  const resolved = path.resolve(raw);
  const storageDir = String(hub?.storage?.dir ?? '').trim();
  const roots = [
    ...(storageDir ? [path.join(storageDir, 'media')] : []),
    ...(Array.isArray(hub?.config?.externalSendDirs) ? hub.config.externalSendDirs : []),
  ]
    .map((p) => String(p ?? '').trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const targetNorm = norm(resolved);
  const hit = roots.some((root) => {
    const rel = path.relative(norm(root), targetNorm);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  });
  if (!hit) return { ok: false, note: `路径不在白名单目录里：${raw}` };
  try {
    if (!fs.statSync(resolved).isFile()) return { ok: false, note: `不是文件：${raw}` };
  } catch {
    return { ok: false, note: `文件不存在：${raw}` };
  }
  return { ok: true, value: resolved };
}

/**
 * 路由处理器。
 * @param {{getHub:()=>object|null, getMind:()=>object|null, getBridge?:()=>object|null, log?:(m:string)=>void, maxBytes?:number}} deps
 */
export function createExternalSendHandler({ getHub, getMind, getBridge, log = () => {}, maxBytes = MAX_BODY_BYTES } = {}) {
  const sent = new Map(); // requestId → { at, body }
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const describe = () => ({
    ok: true,
    path: EXTERNAL_SEND_PATH,
    hint: 'POST { sessionKey | group_id/user_id, text?, images?, quote_message_id?, requestId?, dryRun?, originSessionId?, replyRoute? }',
  });

  return async (req, res) => {
    try {
      if (req.method === 'GET') {
        send(res, 200, describe());
        return;
      }
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, note: '只接受 GET / POST' });
        return;
      }
      const hub = getHub?.() ?? null;
      const mind = getMind?.() ?? null;
      if (!hub || !mind) {
        send(res, 503, { ok: false, note: 'hub 还没装配好' });
        return;
      }
      if (hub.readonly === true) {
        send(res, 403, { ok: false, note: 'hub 现在是只读（shadow 预设或 readonly:true）：外部代发也不发' });
        return;
      }
      let body = null;
      try {
        const text = await readBody(req, maxBytes);
        body = text.trim() === '' ? null : JSON.parse(text);
      } catch (err) {
        send(res, 400, { ok: false, note: `请求体不是合法 JSON：${clip(err?.message ?? err)}` });
        return;
      }
      if (!body || typeof body !== 'object') {
        send(res, 400, { ok: false, note: '空请求体（要 JSON）' });
        return;
      }
      const cfg = hub.config ?? {};
      const token = String(cfg.externalSendToken ?? '').trim();
      if (token) {
        const got = String(req.headers?.['x-hub-token'] ?? body.token ?? '').trim();
        if (got !== token) {
          send(res, 401, { ok: false, note: 'token 不对（x-hub-token）' });
          return;
        }
      }
      const target = parseTarget(body);
      if (!target) {
        send(res, 400, { ok: false, note: '目标认不出：给 sessionKey（group:123 / private:456）或 group_id/user_id' });
        return;
      }
      if (!targetAllowed(hub, target)) {
        send(res, 403, { ok: false, note: `${target.sessionKey} 不在白名单里（agent.groups / agent.privates / externalSend.allow）` });
        return;
      }
      // 私聊引用回源（2026-12-23）：只在显式 replyRoute:true 时启用；默认调用完全不带
      // originSessionId，不产生可回复路由。session id 只进请求体独立字段，绝不拼进 QQ 正文。
      const replyRoute = body.replyRoute === true;
      let originSessionId = null;
      let replyBridge = null;
      if (replyRoute) {
        if (target.type !== 'private') {
          send(res, 400, { ok: false, note: 'replyRoute 只支持私聊（private:*），群聊不记路由' });
          return;
        }
        originSessionId = normalizeOriginSessionId(body.originSessionId);
        if (!originSessionId) {
          send(res, 400, { ok: false, note: 'replyRoute=true 时必须给合法的 originSessionId（字符串，形如 session-…，最长 128）' });
          return;
        }
        replyBridge = getBridge?.() ?? null;
        if (!replyBridge || typeof replyBridge.rememberOutbound !== 'function') {
          send(res, 503, { ok: false, note: 'QQ 私聊引用回源桥还没装配好' });
          return;
        }
        if (replyBridge.enabled === false) {
          send(res, 403, { ok: false, note: 'replyRoute 不可用：chatCommands.superUsers 为空（整条桥不工作）' });
          return;
        }
      }
      const text = String(body.text ?? '');
      if (!text.trim() && !(Array.isArray(body.images) && body.images.length)) {
        send(res, 400, { ok: false, note: 'text 和 images 至少给一个' });
        return;
      }
      if (text.length > MAX_TEXT) {
        send(res, 400, { ok: false, note: `text 太长（${text.length} > ${MAX_TEXT}）` });
        return;
      }
      // requestId 去重：同一 id 10 分钟内只发一次，重试直接回上次结果。
      const rid = String(body.requestId ?? '').trim();
      if (rid) {
        const prev = sent.get(rid);
        if (prev && Date.now() - prev.at < 10 * 60 * 1000) {
          send(res, 200, { ...prev.body, deduped: true });
          return;
        }
      }
      const segments = [];
      const quote = String(body.quote_message_id ?? '').trim();
      if (quote) segments.push({ type: 'reply', data: { id: quote } });
      if (text.trim()) segments.push({ type: 'text', data: { text } });
      const images = [];
      for (const img of Array.isArray(body.images) ? body.images : []) {
        const got = allowedPath(hub, img);
        if (!got.ok) {
          send(res, 400, { ok: false, note: got.note });
          return;
        }
        images.push(got.value);
        segments.push({ type: 'image', data: { file: got.value } });
      }
      const frame = hub.buildMessageFrame({
        message: segments,
        message_type: target.type,
        group_id: target.type === 'group' ? Number(target.id) : undefined,
        user_id: target.type === 'private' ? Number(target.id) : undefined,
      });
      if (body.dryRun === true) {
        send(res, 200, { ok: true, dryRun: true, sessionKey: target.sessionKey, frame });
        return;
      }
      const result = await mind.deliver(
        target.sessionKey,
        {
          messages: [{ segments, text, kind: images.length && !text.trim() ? 'image' : 'text' }],
          text,
          messageType: target.type,
          groupId: target.type === 'group' ? Number(target.id) : undefined,
          userId: target.type === 'private' ? Number(target.id) : undefined,
          external: true,
          source: String(body.source ?? 'external').slice(0, 40),
          ...(replyRoute ? { originSessionId, replyRoute: true } : {}),
        },
        { external: true },
      );
      const firstId = (result?.results ?? []).map((r) => r?.messageId).filter(Boolean)[0] ?? null;
      const out = {
        ok: result != null && result.status !== 'failed',
        sessionKey: target.sessionKey,
        status: result?.status ?? 'no-hub',
        sentCount: result?.sentCount ?? 0,
        total: result?.total ?? 0,
        failedAt: result?.failedAt ?? null,
        retcode: result?.retcode ?? null,
        message_id: firstId,
        ts: result?.at ?? Date.now(),
      };
      if (rid && out.ok) {
        sent.set(rid, { at: Date.now(), body: out });
        while (sent.size > SENT_ID_KEEP) sent.delete(sent.keys().next().value);
      }
      // 只有真发成功、有上游 message_id 才建路由；dryRun 在上面已提前返回，
      // 失败/没 message_id 不记。记账失败不能把「已经发出去」变成 5xx（会诱发重复发）。
      if (replyRoute && out.ok && firstId) {
        try {
          const remembered = replyBridge.rememberOutbound({
            sessionKey: target.sessionKey,
            messageId: firstId,
            originSessionId,
            text,
          });
          if (!remembered) log(`外部代发：回复路由没记上（${target.sessionKey} / ${firstId}）`);
        } catch (err) {
          log(`外部代发：记回复路由异常（${target.sessionKey} / ${firstId}）：${err?.message ?? err}`);
        }
      }
      log(`外部代发 → ${target.sessionKey}：${out.ok ? '已发' : '失败'} ${out.sentCount}/${out.total}`);
      send(res, out.ok ? 200 : 502, out);
    } catch (err) {
      log(`外部代发异常：${err?.message ?? err}`);
      send(res, 500, { ok: false, note: `内部错误：${clip(err?.message ?? err)}` });
    }
  };
}

/**
 * 把路由挂到宿主 webServer 上（与 `installPersonaRoute` 同一形状）。
 * @returns {{available:boolean, path:string, note:string, dispose?:()=>void}}
 */
export function installExternalSendRoute(ctx, deps = {}) {
  const out = { available: false, path: EXTERNAL_SEND_PATH, note: '' };
  const webServer = (ctx && ctx.webServer) || (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined);
  if (!webServer) {
    out.note = '宿主没有 webServer 服务（不是 web 组合）：外部代发入口未装';
    return out;
  }
  if (typeof webServer.register !== 'function') {
    out.note = 'webServer 没有 register（版本不符）：外部代发入口未装';
    return out;
  }
  try {
    out.dispose = webServer.register({
      kind: 'exact',
      path: EXTERNAL_SEND_PATH,
      handler: createExternalSendHandler(deps),
      // DSH 0.3.0-rc.4 起，未声明 auth 的 webServer 路由默认要求浏览器登录态。
      // 这条口子给没有 cookie 的桌面脚本 / 日记链用，必须匿名可达；它自己已有
      // externalSend.token、会话白名单、图片目录与只读闸，宿主也仍会检查 Host/Origin。
      auth: 'anonymous',
    });
    out.available = true;
  } catch (err) {
    out.note = `外部代发入口注册失败：${clip(err?.message ?? err)}`;
  }
  return out;
}
