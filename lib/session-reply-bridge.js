/**
 * QQ 私聊引用回复 → 源 DSH 会话（2026-12-23，六月拍板）。
 *
 * 桌面会话通过 `desktop-qq-send.ps1 -ReplyRoute` 发 QQ 时，显式带 `originSessionId`
 * （取自 `$env:DSH_SESSION_ID`）和 `replyRoute:true`。hub 记下
 * `sessionKey + 外发 message_id → 源会话`；六月**本人在私聊里引用那条 QQ 消息回复**时，
 * 这里直接调 `ctx.sessionController.prompt(..., mode:'steer')`，不经过 hub 模型，
 * 也不把通用的 `session_send_message` 交给 hub。
 *
 * 边界（设计稿 §3/§5，只在 private:* 生效）：
 *  - 只认 `chatCommands.superUsers` 里的账号；空名单整条桥沉默；
 *  - 只认引用过、且路由表里有的外发消息，不解析 QQ 正文里的 session id，不猜"最近一条"；
 *  - 只转文字；带图片/语音/合并转发等入站回复不命中，照常走 `mind.observe`；
 *  - 命中但失败（归档/不存在/subagent 等）：不自动解档、不自动重试，写失败状态，
 *    由调用方经 `mind.deliver` 给同一私聊发一条系统提示；成功完全不回执；
 *  - 路由表落 `<storageDir>/session-bridge/routes.json`（JsonStore 原子写 + 防抖），
 *    7 天 TTL、最多 2000 条；`pending` 中途重启 → 改记 `unknown`，绝不自动重发。
 *
 * 2026-12-23 对 DSH 0.3.0-rc.4 `sessionController.prompt` 的源码级探针结论：
 *  - `mode:'steer'` 空闲会话会起一轮、运行中下一个 step 边界收到（`dsh-agent` steer 契约）；
 *  - 冷会话会 `resolveAgent` 自动 resume；未知 → `session/not-found`，
 *    subagent → `session/agent-busy`（owned by subagent routing），写句柄冲突 → `session/writer-held`；
 *  - **归档会话不会在这里报错**：prompt 会 accepted，直到 `agent/pre-step` 被
 *    `ArchivedSessionGate` 拒绝、loop 结束为 blocked（不会发模型请求）。所以桥在调 prompt 前
 *    自己检查 `workspaceRegistry.archivedSessionIds`，归档直接记失败并发系统提示，
 *    既满足"归档失败可见"，也不让 prompt 去碰归档会话。
 */

import { randomUUID } from 'node:crypto';
import { replyTargetId, segmentsOf } from './protocol.js';

/** 路由表相对于 `storageDir` 的路径。 */
export const SESSION_BRIDGE_FILE = 'session-bridge/routes.json';
/** 路由 / 投递记录保留 7 天。 */
export const SESSION_BRIDGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 路由表最多 2000 条，超出丢最旧的。 */
export const SESSION_BRIDGE_MAX_ROUTES = 2000;
/** 去重记录上限（设计稿只约束路由 2000；投递记录也要有界，5× 足够兜住重连重放）。 */
export const SESSION_BRIDGE_MAX_DELIVERIES = 5000;
/** 失败系统提示的 `hub-out.refs.system` 标记。 */
export const SESSION_BRIDGE_SYSTEM = 'session-reply-bridge';
/** `sessionController.prompt` 的 requestId 前缀。 */
export const SESSION_BRIDGE_REQUEST_PREFIX = 'qq-session-bridge-';

/** 外发原文在路由表里最多留这么多字（只用于转发时摘录确认）。 */
const MAX_ROUTE_TEXT = 500;
/** 来源头里的原文摘录大约 80 字。 */
export const SESSION_BRIDGE_EXCERPT_CHARS = 80;
/** originSessionId 的长度上限（含 `session-` 前缀）。 */
const MAX_ORIGIN_ID_LENGTH = 128;
const ORIGIN_SESSION_RE = /^session-[A-Za-z0-9][A-Za-z0-9._-]*$/;

const clip = (value, max = 180) => {
  const chars = Array.from(String(value ?? ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
};

/**
 * 校验并归一 `originSessionId`。
 *
 * 只认字符串，形如 `session-…`，最长 128；不解析 QQ 正文、不从别处推测。
 * @param {unknown} value
 * @returns {string|null} 合法时返回 trim 后的 id，否则 null
 */
export function normalizeOriginSessionId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > MAX_ORIGIN_ID_LENGTH || !ORIGIN_SESSION_RE.test(id)) return null;
  return id;
}

/** `HH:MM`（本地时区，与 hub 其它时间显示同口径）。 */
export function bridgeHhmm(at) {
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) return '--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 来源头里的原文摘录：压成单行、约 80 字，超长加省略号。 */
export function excerptOf(text, max = SESSION_BRIDGE_EXCERPT_CHARS) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/**
 * 从入站事件里取六月输入的正文：只读 `text` 段，剥掉 `reply` / `at`；
 * 出现任何别的段（图片、语音、视频、合并转发、卡片、表情…）就不算文字回复，返回 null。
 *
 * `↩回复「…」` 是 hub 自己在时间线渲染摘要时加的（`segments.js`），不是六月打的字；
 * 正常情况下它不在原始 text 段里，这里仍把开头这类行剥掉，防某些适配器把它塞回正文。
 *
 * @param {object} event OneBot 事件
 * @returns {string|null} 可转发正文；纯附件 / 空正文返回 null
 */
export function forwardedBodyOf(event) {
  const segments = segmentsOf(event);
  if (!Array.isArray(segments) || segments.length === 0) return null;
  let raw = '';
  for (const segment of segments) {
    const type = String(segment?.type ?? '');
    if (type === 'reply' || type === 'at') continue;
    if (type !== 'text') return null;
    raw += String(segment?.data?.text ?? '');
  }
  let text = raw.replace(/\r\n?/g, '\n').trimStart();
  while (text.startsWith('↩回复')) {
    const newline = text.indexOf('\n');
    if (newline === -1) return null;
    text = text.slice(newline + 1).trimStart();
  }
  const out = text.trim();
  return out ? out : null;
}

/**
 * 送给源会话的正文：一行来源头 + 六月输入的正文。
 *
 * `[六月在 QQ 引用回复你 11:23 发的「…」]`
 * 时间取外发消息记下的 createdAt；摘录取外发原文约 80 字，仅用于确认是哪条。
 */
export function buildForwardedText(route, body) {
  const excerpt = excerptOf(route?.text ?? '') || '（无文字）';
  const at = Number(route?.createdAt);
  return `[六月在 QQ 引用回复你 ${bridgeHhmm(at)} 发的「${excerpt}」]\n${String(body ?? '').trim()}`;
}

/** 错误对象 → `{ code, message }`（RemoteError 的 code 在自身；普通 Error 没有 code）。 */
function codeOf(error) {
  return String(error?.code ?? error?.meta?.code ?? '');
}

/**
 * 失败原因 → 状态里的 error + 给六月看的系统提示。
 *
 * 归档由桥自己判定（code 不存在于宿主），其余沿用 `sessionController` 的稳定错误码。
 */
export function describeFailure(error) {
  const code = codeOf(error);
  const raw = String(error?.message ?? error ?? '未知错误').trim();
  const short = clip(raw, 140);
  // QQ 正文里不出现 session id（宿主错误消息常带 `session "session-…"`；状态里可留原文，
  // 发到 QQ 的系统提示必须先抹掉）。
  const safeShort = clip(raw.replace(/session-[A-Za-z0-9][A-Za-z0-9._-]*/g, '（会话）'), 140);
  if (code === 'session-reply-bridge/archived') {
    return {
      error: '目标开发会话已归档（不会自动解档）',
      notice: '[没转出去] 目标开发会话已归档/不存在：已归档，不会自动解档。',
    };
  }
  if (code === 'session/not-found') {
    return {
      error: `目标开发会话不存在（session/not-found）${short ? `：${short}` : ''}`,
      notice: '[没转出去] 目标开发会话已归档/不存在：不存在（session/not-found）。',
    };
  }
  if (code === 'session/agent-busy' && /subagent/i.test(raw)) {
    return {
      error: `目标不是普通开发会话（subagent）：${short}`,
      notice: '[没转出去] 目标开发会话已归档/不存在：目标是 subagent 会话，不收普通回复。',
    };
  }
  if (code === 'session/writer-held') {
    return {
      error: `目标开发会话正被另一个写入者占用（session/writer-held）${short ? `：${short}` : ''}`,
      notice: `[没转出去] 目标开发会话正被另一个写入者占用：${safeShort || 'session/writer-held'}`,
    };
  }
  if (code === 'session-reply-bridge/no-controller') {
    return {
      error: '宿主没有可用的 sessionController 服务',
      notice: '[没转出去] 宿主暂时没有 sessionController，这条回复没送达源会话。',
    };
  }
  return {
    error: short ? `${code ? `[${code}] ` : ''}${short}` : '未知错误',
    notice: `[没转出去] 目标开发会话没收到这条回复：${safeShort || '未知错误'}`,
  };
}

/**
 * 路由表 + 入站匹配 + prompt 投递 + 去重/状态。
 *
 * 所有入站判定都是**同步**的：`tryRouteInbound` 返回 true 时 hook 直接 return（不调
 * `mind.observe`），真正的 prompt 调用异步进行、失败也不抛回上游转发链路。
 */
export class SessionReplyBridge {
  #superUsers;
  #getSessionController;
  #isArchived;
  #deliverSystemNotice;
  #now;
  #requestId;
  #routes = new Map();
  #deliveries = new Map();
  #inflight = new Set();
  #abort = new AbortController();
  #stats = { hits: 0, accepted: 0, failed: 0, duplicates: 0, notices: 0 };
  #lastError = null;
  #lastErrorAt = null;

  /**
   * @param {object} deps
   * @param {object|null} [deps.storage] 现有 JsonStore
   * @param {(msg:string)=>void} [deps.log]
   * @param {string[]} [deps.superUsers] `chatCommands.superUsers`（唯一权威名单）
   * @param {()=>object|null} [deps.getSessionController]
   * @param {(sessionId:string)=>boolean} [deps.isArchived]
   * @param {(sessionKey:string, text:string)=>Promise|object} [deps.deliverSystemNotice]
   * @param {()=>number} [deps.now]
   * @param {number} [deps.ttlMs]
   * @param {number} [deps.maxRoutes]
   * @param {number} [deps.maxDeliveries]
   * @param {()=>string} [deps.makeRequestId]
   */
  constructor({
    storage = null,
    log = () => {},
    superUsers = [],
    getSessionController = null,
    isArchived = null,
    deliverSystemNotice = null,
    now = () => Date.now(),
    ttlMs = SESSION_BRIDGE_TTL_MS,
    maxRoutes = SESSION_BRIDGE_MAX_ROUTES,
    maxDeliveries = SESSION_BRIDGE_MAX_DELIVERIES,
    makeRequestId = () => `${SESSION_BRIDGE_REQUEST_PREFIX}${randomUUID()}`,
  } = {}) {
    this.storage = storage;
    this.log = log;
    this.#superUsers = new Set(
      (Array.isArray(superUsers) ? superUsers : []).map((id) => String(id).trim()).filter(Boolean),
    );
    this.#getSessionController = typeof getSessionController === 'function' ? getSessionController : () => null;
    this.#isArchived = typeof isArchived === 'function' ? isArchived : () => false;
    this.#deliverSystemNotice = typeof deliverSystemNotice === 'function' ? deliverSystemNotice : null;
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#requestId = typeof makeRequestId === 'function' ? makeRequestId : () => `${SESSION_BRIDGE_REQUEST_PREFIX}${randomUUID()}`;
    this.ttlMs = Math.max(1, Number(ttlMs) || SESSION_BRIDGE_TTL_MS);
    this.maxRoutes = Math.max(1, Number(maxRoutes) || SESSION_BRIDGE_MAX_ROUTES);
    this.maxDeliveries = Math.max(1, Number(maxDeliveries) || SESSION_BRIDGE_MAX_DELIVERIES);
    this.#load();
  }

  /** 空超管名单 = 整条桥不工作（设计稿 §5）。 */
  get enabled() {
    return this.#superUsers.size > 0;
  }

  /** `onebot_hub_status.sessionReplyBridge` 的统计（路由数、命中数、成功/失败、最后错误…）。 */
  get stats() {
    let pending = 0;
    let unknown = 0;
    for (const delivery of this.#deliveries.values()) {
      if (delivery.state === 'pending') pending += 1;
      else if (delivery.state === 'unknown') unknown += 1;
    }
    return {
      enabled: this.enabled,
      routes: this.#routes.size,
      maxRoutes: this.maxRoutes,
      ttlMs: this.ttlMs,
      deliveries: this.#deliveries.size,
      pending,
      unknown,
      hits: this.#stats.hits,
      accepted: this.#stats.accepted,
      failed: this.#stats.failed,
      duplicates: this.#stats.duplicates,
      notices: this.#stats.notices,
      lastError: this.#lastError,
      lastErrorAt: this.#lastErrorAt,
    };
  }

  /**
   * 外发成功后记下「这条 QQ 消息 → 源会话」。只接受私聊、合法 originSessionId、
   * 非空 messageId；其它一律拒绝（返回 null），不留半条路由。
   *
   * @param {{sessionKey?:string, messageId?:string|number, originSessionId?:string, text?:string}} input
   * @returns {object|null} 记下的路由记录
   */
  rememberOutbound({ sessionKey, messageId, originSessionId, text } = {}) {
    const keyOfSession = String(sessionKey ?? '').trim();
    const id = messageId === undefined || messageId === null ? '' : String(messageId).trim();
    const origin = normalizeOriginSessionId(originSessionId);
    if (!/^private:[^\s|]+$/.test(keyOfSession) || !id || id.includes('|') || !origin) return null;
    const now = this.#now();
    this.#pruneRoutes(now);
    const key = `${keyOfSession}|${id}`;
    const existing = this.#routes.get(key);
    const route = {
      key,
      sessionKey: keyOfSession,
      messageId: id,
      originSessionId: origin,
      text: clip(text ?? '', MAX_ROUTE_TEXT),
      // 重复记同一条时保留首次 createdAt，不能让 TTL 被重试无限续期。
      createdAt: existing?.createdAt ?? now,
    };
    this.#routes.set(key, route);
    this.#enforceMaxRoutes();
    this.#scheduleSave();
    return { ...route };
  }

  /**
   * 入站同步分诊：true = 这条消息已经由桥接管（要么刚转，要么是重放，不进 mind.observe）；
   * false = 非命中/已过期/无 controller，照原路走 `mind.observe`。
   *
   * 只有全部条件成立才接管：post_type=message（不是 message_sent）、private:*、
   * 发送者在 superUsers、reply 段命中 `(sessionKey, message_id)` 且未过期、
   * 正文是纯文字（允许 reply/at，无附件）、有入站 message_id 可去重。
   *
   * @param {object} entry 时间线条目（会写 `refs.sessionBridge`）
   * @param {{event?:object, isSelf?:boolean}} [info] hub 钩子给的上下文
   * @returns {boolean}
   */
  tryRouteInbound(entry, info = {}) {
    if (!this.enabled || !entry || typeof entry !== 'object') return false;
    const event = info?.event ?? entry.payload ?? null;
    if (!event || event.post_type !== 'message' || info?.isSelf === true) return false;
    if (event.message_type !== 'private') return false;
    const sender = String(event.user_id ?? event.sender?.user_id ?? '').trim();
    if (!sender || !this.#superUsers.has(sender)) return false;
    const sessionKey = String(entry.sessionKey ?? '');
    if (sessionKey !== `private:${sender}`) return false;
    const replyId = replyTargetId(event);
    if (!replyId) return false;
    const routeKey = `${sessionKey}|${replyId}`;
    const route = this.#routes.get(routeKey);
    if (!route) return false;
    const now = this.#now();
    if (now - route.createdAt > this.ttlMs) {
      this.#routes.delete(routeKey);
      this.#scheduleSave();
      return false;
    }
    const inboundMessageId = String(event.message_id ?? entry.refs?.message_id ?? '').trim();
    if (!inboundMessageId) return false;

    // 同一条入站消息只处理一次：已经记过（pending / accepted / failed / unknown）说明
    // 它是重连重放。仍返回 true 接管掉，否则重放会掉进 mind.observe 让 hub 模型重复答。
    const prior = this.#deliveries.get(inboundMessageId);
    if (prior) {
      this.#stats.duplicates += 1;
      this.#setEntryState(entry, {
        state: prior.state,
        sessionId: route.originSessionId,
        requestId: prior.requestId ?? null,
        at: prior.at ?? now,
        duplicate: true,
      });
      this.log(`QQ 引用回源：重复入站 ${inboundMessageId} 已忽略（原状态 ${prior.state}）`);
      return true;
    }

    const body = forwardedBodyOf(event);
    if (body == null) return false; // 带附件/非文字：不命中，照常给 hub 知理
    const controller = this.#controller();
    if (!controller || typeof controller.prompt !== 'function') return false;

    this.#pruneDeliveries(now);
    const requestId = this.#requestId();
    const delivery = { inboundMessageId, routeKey, state: 'pending', requestId, at: now };
    this.#deliveries.set(inboundMessageId, delivery);
    this.#enforceMaxDeliveries();
    this.#setEntryState(entry, {
      state: 'pending',
      sessionId: route.originSessionId,
      requestId,
      at: now,
    });
    this.#stats.hits += 1;
    // pending 必须先落盘再调 prompt：进程若在中间崩，重启看到 pending → unknown，不自动重发。
    this.#persistNow();

    const task = Promise.resolve()
      .then(() => this.#deliverInbound({ route, routeKey, delivery, entry, inboundMessageId, body }))
      .catch((err) => {
        // #deliverInbound 自己已兜住所有投递错误；这里只兜写状态/日志时的意外，绝不再抛。
        this.#lastError = clip(err?.message ?? err, 200);
        this.#lastErrorAt = this.#now();
        this.log(`QQ 引用回源桥内部异常：${err?.message ?? err}`);
      });
    this.#inflight.add(task);
    task.then(
      () => this.#inflight.delete(task),
      () => this.#inflight.delete(task),
    );
    return true;
  }

  /** 等所有在飞投递收尾（测试与诊断用）。 */
  async whenIdle() {
    while (this.#inflight.size > 0) {
      await Promise.allSettled([...this.#inflight]);
    }
  }

  /** 插件卸载：取消尚未开始的 prompt，强制把当前状态刷盘（已发出的不重试）。 */
  stop() {
    try {
      this.#abort.abort();
    } catch {
      /* 已 aborted 也会抛？忽略 */
    }
    try {
      this.#persistNow();
    } catch {
      /* 收摊不能抛 */
    }
  }

  #controller() {
    try {
      const controller = this.#getSessionController();
      return controller ?? null;
    } catch {
      return null;
    }
  }

  async #deliverInbound({ route, routeKey, delivery, entry, inboundMessageId, body }) {
    try {
      if (this.#isArchivedSafe(route.originSessionId)) {
        const err = new Error('目标开发会话已归档');
        err.code = 'session-reply-bridge/archived';
        throw err;
      }
      const controller = this.#controller();
      if (!controller || typeof controller.prompt !== 'function') {
        const err = new Error('sessionController.prompt 不可用');
        err.code = 'session-reply-bridge/no-controller';
        throw err;
      }
      const requestId = delivery.requestId;
      const request = {
        requestId,
        sessionId: route.originSessionId,
        mode: 'steer',
        content: [{ type: 'text', text: buildForwardedText(route, body) }],
      };
      const response = await controller.prompt(request, this.#abort.signal);
      if (!response || response.accepted !== true) {
        const err = new Error('sessionController.prompt 没有返回 { accepted: true }');
        err.code = 'session-reply-bridge/not-accepted';
        throw err;
      }
      const at = this.#now();
      delivery.state = 'accepted';
      delivery.at = at;
      delete delivery.error;
      this.#setEntryState(entry, {
        state: 'accepted',
        sessionId: route.originSessionId,
        requestId,
        at,
      });
      this.#stats.accepted += 1;
      this.#persistNow();
      this.log(`QQ 引用回源：已转回 ${route.originSessionId}（入站 ${inboundMessageId}，requestId ${requestId}）`);
    } catch (err) {
      const failure = describeFailure(err);
      const at = this.#now();
      delivery.state = 'failed';
      delivery.at = at;
      delivery.error = failure.error;
      this.#setEntryState(entry, {
        state: 'failed',
        sessionId: route.originSessionId,
        requestId: delivery.requestId,
        at,
        error: failure.error,
      });
      this.#stats.failed += 1;
      this.#lastError = failure.error;
      this.#lastErrorAt = at;
      this.#persistNow();
      this.log(`QQ 引用回源失败（入站 ${inboundMessageId}，路由 ${routeKey}）：${failure.error}`);
      await this.#notifyFailure(route.sessionKey, failure.notice);
    }
  }

  async #notifyFailure(sessionKey, text) {
    if (!this.#deliverSystemNotice) return;
    try {
      const result = await this.#deliverSystemNotice(sessionKey, text);
      this.#stats.notices += 1;
      if (result && result.status === 'failed') {
        this.log(`QQ 引用回源：失败系统提示没发出去（${sessionKey}）：${result.error ?? result.retcode ?? 'unknown'}`);
      }
    } catch (err) {
      this.log(`QQ 引用回源：失败系统提示发送异常（${sessionKey}）：${err?.message ?? err}`);
    }
  }

  #isArchivedSafe(sessionId) {
    try {
      return this.#isArchived(sessionId) === true;
    } catch {
      return false;
    }
  }

  #setEntryState(entry, state) {
    if (!entry || typeof entry !== 'object') return;
    entry.refs = { ...(entry.refs ?? {}), sessionBridge: { ...state } };
  }

  // ------------------------------------------------------------ 持久化与清理

  #snapshot() {
    return {
      version: 1,
      routes: [...this.#routes.values()].map((route) => ({ ...route })),
      deliveries: [...this.#deliveries.values()].map((delivery) => ({ ...delivery })),
    };
  }

  #scheduleSave() {
    if (typeof this.storage?.schedule !== 'function') return false;
    return this.storage.schedule(SESSION_BRIDGE_FILE, () => this.#snapshot());
  }

  #persistNow() {
    if (typeof this.storage?.write === 'function') {
      // 原子写直接落盘（pending/accepted/failed 这些状态边界不能停在防抖窗口里）。
      return this.storage.write(SESSION_BRIDGE_FILE, this.#snapshot());
    }
    this.#scheduleSave();
    return typeof this.storage?.flush === 'function' ? Boolean(this.storage.flush()) : false;
  }

  #load() {
    const raw = this.storage && typeof this.storage.read === 'function'
      ? this.storage.read(SESSION_BRIDGE_FILE, null)
      : null;
    if (!raw || typeof raw !== 'object') return;
    const now = this.#now();
    let dirty = false;

    for (const row of Array.isArray(raw.routes) ? raw.routes : []) {
      const sessionKey = String(row?.sessionKey ?? '');
      const messageId = row?.messageId === undefined || row?.messageId === null ? '' : String(row.messageId);
      const originSessionId = normalizeOriginSessionId(row?.originSessionId);
      const createdAt = Number(row?.createdAt);
      if (!/^private:[^\s|]+$/.test(sessionKey) || !messageId || messageId.includes('|') || !originSessionId
        || !Number.isFinite(createdAt) || createdAt <= 0) {
        dirty = true;
        continue;
      }
      if (now - createdAt > this.ttlMs) {
        dirty = true;
        continue;
      }
      const key = `${sessionKey}|${messageId}`;
      this.#routes.set(key, {
        key,
        sessionKey,
        messageId,
        originSessionId,
        text: clip(row?.text ?? '', MAX_ROUTE_TEXT),
        createdAt,
      });
    }
    if (this.#routes.size > this.maxRoutes) dirty = true;
    this.#enforceMaxRoutes();

    for (const row of Array.isArray(raw.deliveries) ? raw.deliveries : []) {
      const inboundMessageId = String(row?.inboundMessageId ?? '').trim();
      const routeKey = String(row?.routeKey ?? '');
      const at = Number(row?.at);
      const state = String(row?.state ?? '');
      if (!inboundMessageId || !routeKey || !Number.isFinite(at) || !['pending', 'accepted', 'failed', 'unknown'].includes(state)
        || now - at > this.ttlMs) {
        dirty = true;
        continue;
      }
      const delivery = {
        inboundMessageId,
        routeKey,
        state,
        requestId: row?.requestId == null ? null : String(row.requestId),
        at,
        ...(row?.error ? { error: String(row.error) } : {}),
      };
      if (state === 'pending') {
        // 进程在调 prompt 前后、落结果前崩了：不知道到底送没送，标 unknown，绝不自动重发。
        delivery.state = 'unknown';
        delivery.error = delivery.error || '重启时仍是 pending：不自动重发';
        dirty = true;
      }
      this.#deliveries.set(inboundMessageId, delivery);
    }
    if (this.#deliveries.size > this.maxDeliveries) dirty = true;
    this.#enforceMaxDeliveries();

    if (dirty) {
      try {
        this.#persistNow();
      } catch (err) {
        this.log(`QQ 引用回源：清理后的路由表写回失败：${err?.message ?? err}`);
      }
    }
  }

  #pruneRoutes(now) {
    for (const [key, route] of this.#routes) {
      if (now - route.createdAt > this.ttlMs) this.#routes.delete(key);
    }
    this.#enforceMaxRoutes();
  }

  #enforceMaxRoutes() {
    if (this.#routes.size <= this.maxRoutes) return;
    const ordered = [...this.#routes.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const route of ordered.slice(0, ordered.length - this.maxRoutes)) this.#routes.delete(route.key);
  }

  #pruneDeliveries(now) {
    for (const [id, delivery] of this.#deliveries) {
      if (now - delivery.at > this.ttlMs) this.#deliveries.delete(id);
    }
    this.#enforceMaxDeliveries();
  }

  #enforceMaxDeliveries() {
    if (this.#deliveries.size <= this.maxDeliveries) return;
    const ordered = [...this.#deliveries.values()].sort((a, b) => a.at - b.at);
    for (const delivery of ordered.slice(0, ordered.length - this.maxDeliveries)) {
      this.#deliveries.delete(delivery.inboundMessageId);
    }
  }
}

export default SessionReplyBridge;
