/**
 * QQ 私聊引用回复 → 源 DSH 会话（`lib/session-reply-bridge.js`）自包含测试。
 *
 * 覆盖设计稿 §8 的 A–G：
 *  - 私聊/超管/引用/纯文字/未过期才命中，其余照原路（这里断言不接管）；
 *  - prompt 恰好一次、`mode:'steer'`、源会话 id、来源头 + 六月正文；成功后时间线状态；
 *  - 重复入站只处理一次、不同入站引用同一条外发各转一次；
 *  - 归档/不存在/subagent 失败：不重试、QQ 一次系统提示、状态与统计可见；
 *  - routes.json 重启读回、7 天 TTL、2000 条上限、pending→unknown 不重发；
 *  - external-send 只收显式 replyRoute:true + 合法 originSessionId，失败/dryRun/无 message_id 不记路由；
 *  - mind.deliver 的 hub-out.refs 带 originSessionId / message_id。
 *
 * 不联网、不读环境变量；所有 prompt / 提示发送 / 时间都是 fake。
 * 跑法：node test/session-reply-bridge.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { JsonStore } from '../lib/storage.js';
import {
  SESSION_BRIDGE_MAX_ROUTES,
  SESSION_BRIDGE_TTL_MS,
  SessionReplyBridge,
  bridgeHhmm,
  buildForwardedText,
  excerptOf,
  forwardedBodyOf,
  normalizeOriginSessionId,
} from '../lib/session-reply-bridge.js';
import { createExternalSendHandler } from '../lib/external-send.js';
import { Mind } from '../lib/mind.js';

let passed = 0;
const cases = [];
const pending = [];
function t(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pending.push(
        out.then(
          () => {
            passed += 1;
            cases.push({ name, ok: true });
          },
          (err) => cases.push({ name, ok: false, error: String(err?.stack ?? err) }),
        ),
      );
      return;
    }
    passed += 1;
    cases.push({ name, ok: true });
  } catch (err) {
    cases.push({ name, ok: false, error: String(err?.stack ?? err) });
  }
}

const SUPER = '791625996';
const OTHER = '888888';
const ORIGIN = 'session-11111111-1111-4111-8111-111111111111';
const ORIGIN2 = 'session-22222222-2222-4222-8222-222222222222';
const NOW = new Date(2026, 11, 23, 11, 23, 0).getTime();
const tmpDirs = [];

function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-session-bridge-'));
  tmpDirs.push(dir);
  return dir;
}

let ridSeq = 0;
function makeBridge({
  storage = new JsonStore({ dir: '' }),
  now = () => NOW,
  controller,
  superUsers = [SUPER],
  isArchived = () => false,
  deliverSystemNotice,
  ttlMs,
  maxRoutes,
  maxDeliveries,
} = {}) {
  const calls = { prompt: [], notices: [], logs: [] };
  const defaultController = {
    prompt: async (request, signal) => {
      calls.prompt.push({ request, signal });
      return { accepted: true };
    },
  };
  const bridge = new SessionReplyBridge({
    storage,
    log: (line) => calls.logs.push(String(line)),
    superUsers,
    getSessionController: () => controller ?? defaultController,
    isArchived,
    deliverSystemNotice: deliverSystemNotice ?? (async (sessionKey, text) => {
      calls.notices.push({ sessionKey, text });
      return { status: 'ok' };
    }),
    now,
    makeRequestId: () => `qq-session-bridge-test-${++ridSeq}`,
    ttlMs,
    maxRoutes,
    maxDeliveries,
  });
  return { bridge, calls };
}

function quoteEvent({
  userId = SUPER,
  messageType = 'private',
  messageId = 91001,
  quote = '1689152200',
  text = '按这个改',
  extra = [],
  withReply = true,
  groupId,
} = {}) {
  const message = [];
  if (withReply) message.push({ type: 'reply', data: { id: quote } });
  if (text !== null) message.push({ type: 'text', data: { text } });
  message.push(...extra);
  return {
    post_type: 'message',
    message_type: messageType,
    self_id: 3845702023,
    user_id: userId,
    message_id: messageId,
    ...(groupId === undefined ? {} : { group_id: groupId }),
    message,
    sender: { user_id: userId, nickname: userId === SUPER ? '六月' : '群友' },
  };
}

function entryFor(event, sessionKey) {
  return {
    id: `t-in-${event.message_id}`,
    ts: NOW,
    direction: 'upstream-in',
    kind: event.message_type === 'private' ? 'private_message' : 'group_message',
    sessionKey: sessionKey ?? (event.message_type === 'private' ? `private:${event.user_id}` : `group:${event.group_id}`),
    refs: { message_id: event.message_id },
    payload: event,
  };
}

const ROUTE_TEXT = '请把测试跑完，把结果贴回来';
function addRoute(bridge, overrides = {}) {
  return bridge.rememberOutbound({
    sessionKey: `private:${SUPER}`,
    messageId: '1689152200',
    originSessionId: ORIGIN,
    text: ROUTE_TEXT,
    ...overrides,
  });
}

function expectAccepted(entry, requestIdPrefix = 'qq-session-bridge-test-') {
  assert.equal(entry.refs.sessionBridge.state, 'accepted');
  assert.equal(entry.refs.sessionBridge.sessionId, ORIGIN);
  assert.match(String(entry.refs.sessionBridge.requestId), new RegExp(`^${requestIdPrefix}`));
  assert.equal(typeof entry.refs.sessionBridge.at, 'number');
}

t('纯函数：originSessionId 只认 session-… 字符串，trim 后 ≤128', () => {
  assert.equal(normalizeOriginSessionId(ORIGIN), ORIGIN);
  assert.equal(normalizeOriginSessionId(`  ${ORIGIN}  `), ORIGIN);
  for (const bad of [null, 123, {}, '', '   ', 'oops', 'session-', 'session-bad id', `${ORIGIN} 尾巴`, `${ORIGIN}!`, `x${'a'.repeat(128)}`]) {
    assert.equal(normalizeOriginSessionId(bad), null, `不该接受：${String(bad)}`);
  }
  assert.equal(normalizeOriginSessionId(`session-${'a'.repeat(120)}`), `session-${'a'.repeat(120)}`);
});

t('纯函数：forwardedBodyOf 只取 text，剥掉 reply/at 与 hub 的 ↩回复摘要；附件不命中', () => {
  const replyAt = {
    message: [
      { type: 'reply', data: { id: 1 } },
      { type: 'at', data: { qq: SUPER } },
      { type: 'text', data: { text: '第一行' } },
      { type: 'text', data: { text: '\n第二行' } },
    ],
  };
  assert.equal(forwardedBodyOf(replyAt), '第一行\n第二行');
  assert.equal(forwardedBodyOf({ message: [{ type: 'reply', data: { id: 1 } }, { type: 'text', data: { text: '↩回复「旧的」\n真正的正文\n第二行' } }] }), '真正的正文\n第二行');
  assert.equal(forwardedBodyOf({ message: [{ type: 'reply', data: { id: 1 } }] }), null);
  assert.equal(forwardedBodyOf({ message: [{ type: 'reply', data: { id: 1 } }, { type: 'text', data: { text: '  ' } }] }), null);
  for (const segment of [
    { type: 'image', data: { file: 'a.png' } },
    { type: 'record', data: { file: 'a.amr' } },
    { type: 'video', data: { file: 'a.mp4' } },
    { type: 'forward', data: { id: 'fw1' } },
    { type: 'json', data: { data: '{}' } },
    { type: 'face', data: { id: 1 } },
  ]) {
    assert.equal(
      forwardedBodyOf({ message: [{ type: 'reply', data: { id: '1' } }, { type: 'text', data: { text: '文字' } }, segment] }),
      null,
      `带 ${segment.type} 的回复不该命中转发`,
    );
  }
});

t('纯函数：来源头带 11:23 与约 80 字原文摘录，正文原文另起一行', () => {
  const long = ` ${'啊'.repeat(100)}\n第二行 `;
  assert.equal(excerptOf(long, 80), `${'啊'.repeat(80)}…`);
  const route = { text: long, createdAt: NOW };
  assert.equal(bridgeHhmm(NOW), '11:23');
  assert.equal(buildForwardedText(route, '六月正文'), `[六月在 QQ 引用回复你 11:23 发的「${'啊'.repeat(80)}…」]\n六月正文`);
  assert.match(buildForwardedText({ text: '', createdAt: NOW }, '正文'), /「（无文字）」/);
});

t('外发记账：合法私聊 + 源会话写进 routes.json；非法输入不记', async () => {
  const dir = makeDir();
  const storage = new JsonStore({ dir, debounceMs: 10 });
  const { bridge } = makeBridge({ storage });
  const route = addRoute(bridge);
  assert.equal(route.key, `private:${SUPER}|1689152200`);
  assert.equal(route.sessionKey, `private:${SUPER}`);
  assert.equal(route.messageId, '1689152200');
  assert.equal(route.originSessionId, ORIGIN);
  assert.equal(route.text, ROUTE_TEXT);
  assert.equal(route.createdAt, NOW);
  assert.equal(bridge.stats.routes, 1);
  const again = addRoute(bridge);
  assert.equal(again.key, route.key);
  assert.equal(again.createdAt, route.createdAt, '重复记同一条保留首次 createdAt');
  assert.equal(bridge.stats.routes, 1, '同一 message_id 重复 remember 只留一条');
  assert.equal(addRoute(bridge, { sessionKey: 'group:123' }), null, '群聊不记');
  assert.equal(addRoute(bridge, { originSessionId: 'oops' }), null, '非法 origin 不记');
  assert.equal(addRoute(bridge, { messageId: '' }), null, '无 message_id 不记');
  storage.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'session-bridge', 'routes.json'), 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.routes.length, 1);
  assert.equal(raw.routes[0].originSessionId, ORIGIN);
  assert.deepEqual(raw.deliveries, []);
});

t('命中成功：超管私聊引用 → prompt 恰好一次、steer、来源头+正文；entry 写 accepted', async () => {
  const { bridge, calls } = makeBridge();
  addRoute(bridge);
  const event = quoteEvent({ messageId: 91001, text: '跑完贴结果' });
  const entry = entryFor(event);
  assert.equal(bridge.tryRouteInbound(entry, { event }), true, '命中应返回 true（不进 mind.observe）');
  assert.equal(entry.refs.sessionBridge.state, 'pending');
  await bridge.whenIdle();
  assert.equal(calls.prompt.length, 1);
  const { request, signal } = calls.prompt[0];
  assert.match(String(request.requestId), /^qq-session-bridge-test-/);
  assert.equal(request.sessionId, ORIGIN);
  assert.equal(request.mode, 'steer');
  assert.deepEqual(request.content, [{
    type: 'text',
    text: `[六月在 QQ 引用回复你 11:23 发的「${ROUTE_TEXT}」]\n跑完贴结果`,
  }]);
  assert.ok(signal instanceof AbortSignal);
  expectAccepted(entry);
  assert.equal(entry.refs.sessionBridge.requestId, request.requestId);
  assert.equal(calls.notices.length, 0, '成功不应发 QQ 回执');
  const stats = bridge.stats;
  assert.equal(stats.hits, 1);
  assert.equal(stats.accepted, 1);
  assert.equal(stats.failed, 0);
  assert.equal(stats.deliveries, 1);
});

await (async () => {
  const checks = [];
  const check = async (label, fn) => {
    try {
      await fn();
      checks.push({ label, ok: true });
    } catch (err) {
      checks.push({ label, ok: false, error: String(err?.message ?? err) });
    }
  };
  await check('非命中：非超管/群聊/非引用/普通消息/别的会话/过期/附件/无 controller/空超管 → false 且不 prompt', async () => {
    // ① 非超管
    {
      const { bridge, calls } = makeBridge();
      addRoute(bridge);
      const event = quoteEvent({ userId: 12345, messageId: 91101 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
    }
    // ② 群聊（超管本人也不行）
    {
      const { bridge, calls } = makeBridge();
      addRoute(bridge);
      const event = quoteEvent({ messageType: 'group', groupId: 118384066, messageId: 91102, userId: SUPER });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
    }
    // ③ 不引用
    {
      const { bridge, calls } = makeBridge();
      addRoute(bridge);
      const event = quoteEvent({ withReply: false, messageId: 91103 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
    }
    // ④ 引用普通 hub-out（没记过路由）
    {
      const { bridge, calls } = makeBridge();
      addRoute(bridge);
      const event = quoteEvent({ quote: '999999999', messageId: 91104 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
    }
    // ⑤ 引用别的会话的消息：同一个 message_id 只在 private:OTHER 的路由表里
    {
      const { bridge, calls } = makeBridge({ superUsers: [SUPER, OTHER] });
      addRoute(bridge, { sessionKey: `private:${OTHER}`, messageId: '1689152201', originSessionId: ORIGIN2 });
      const event = quoteEvent({ quote: '1689152201', messageId: 91105 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
    }
    // ⑥ 过期
    {
      let now = NOW;
      const { bridge, calls } = makeBridge({ now: () => now, ttlMs: 1000 });
      addRoute(bridge);
      now += 1001;
      const event = quoteEvent({ messageId: 91106 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
      assert.equal(bridge.stats.routes, 0, '过期路由被清掉');
    }
    // ⑦ 带附件（图片/语音/合并转发）的引用回复不命中
    for (const extra of [
      [{ type: 'image', data: { file: 'a.png' } }],
      [{ type: 'record', data: { file: 'a.amr' } }],
      [{ type: 'forward', data: { id: 'fw1' } }],
    ]) {
      const { bridge, calls } = makeBridge();
      addRoute(bridge);
      const event = quoteEvent({ messageId: 91107, extra });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
      assert.equal(bridge.stats.hits, 0);
    }
    // ⑧ 没有 sessionController 服务：放回普通路径
    {
      const { bridge, calls } = makeBridge({ controller: { prompt: null } });
      addRoute(bridge);
      // controller 存在但 prompt 不可调用，同样视为没有可用服务
      const event = quoteEvent({ messageId: 91108 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
      assert.equal(bridge.stats.deliveries, 0);
    }
    // ⑨ superUsers 空名单：整条桥不工作
    {
      const { bridge, calls } = makeBridge({ superUsers: [] });
      addRoute(bridge);
      assert.equal(bridge.enabled, false);
      const event = quoteEvent({ messageId: 91109 });
      assert.equal(bridge.tryRouteInbound(entryFor(event), { event }), false);
      assert.equal(calls.prompt.length, 0);
    }
  });

  await check('重复入站只处理一次；不同入站引用同一条外发各转一次', async () => {
    const { bridge, calls } = makeBridge();
    addRoute(bridge);
    const first = quoteEvent({ messageId: 92001, text: '第一句' });
    const firstEntry = entryFor(first);
    assert.equal(bridge.tryRouteInbound(firstEntry, { event: first }), true);
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 1);

    const replayEntry = entryFor(first);
    assert.equal(bridge.tryRouteInbound(replayEntry, { event: first }), true, '重放仍由桥接管，不落到 mind.observe');
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 1, '同一入站 message_id 只调一次 prompt');
    assert.equal(bridge.stats.duplicates, 1);
    assert.equal(replayEntry.refs.sessionBridge.duplicate, true);
    assert.equal(replayEntry.refs.sessionBridge.state, 'accepted');
    assert.equal(calls.notices.length, 0);

    const second = quoteEvent({ messageId: 92002, text: '第二句' });
    assert.equal(bridge.tryRouteInbound(entryFor(second), { event: second }), true);
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 2);
    assert.match(calls.prompt[1].request.content[0].text, /第二句$/);
    assert.equal(bridge.stats.hits, 2);
    assert.equal(bridge.stats.accepted, 2);
  });

  await check('失败：归档不调 prompt、不重试，QQ 一条系统提示，状态/统计可见', async () => {
    const { bridge, calls } = makeBridge({ isArchived: (id) => id === ORIGIN });
    addRoute(bridge);
    const event = quoteEvent({ messageId: 93001 });
    const entry = entryFor(event);
    assert.equal(bridge.tryRouteInbound(entry, { event }), true);
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 0, '归档在 prompt 之前就被拦下，不让 sessionController 自动 resume 它');
    assert.equal(entry.refs.sessionBridge.state, 'failed');
    assert.match(String(entry.refs.sessionBridge.error), /归档/);
    assert.equal(calls.notices.length, 1);
    assert.equal(calls.notices[0].sessionKey, `private:${SUPER}`);
    assert.match(calls.notices[0].text, /^\[没转出去\]/);
    assert.match(calls.notices[0].text, /归档/);
    assert.equal(bridge.stats.failed, 1);
    assert.match(String(bridge.stats.lastError), /归档/);
    assert.equal(typeof bridge.stats.lastErrorAt, 'number');
    // 重放已失败的入站：不重试（不多调 prompt、不多发提示）
    const replay = entryFor(event);
    assert.equal(bridge.tryRouteInbound(replay, { event }), true);
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 0);
    assert.equal(calls.notices.length, 1);
    assert.equal(bridge.stats.failed, 1);
  });

  await check('失败：不存在/subagent 的 prompt 拒绝 → 各失败一次、各一条系统提示、不自动重试', async () => {
    const variants = [
      {
        label: 'not-found',
        error: Object.assign(new Error('session "session-missing" not found'), { code: 'session/not-found' }),
        match: /不存在/,
        notice: /不存在/,
      },
      {
        label: 'subagent',
        error: Object.assign(new Error('session "session-sub" is owned by subagent routing'), { code: 'session/agent-busy' }),
        match: /subagent/,
        notice: /subagent/,
      },
      {
        label: 'writer-held',
        error: Object.assign(new Error('already owned by an active write handle'), { code: 'session/writer-held' }),
        match: /写入者/,
        notice: /写入者/,
      },
      {
        label: 'generic',
        error: new Error(`prompt rejected for "${ORIGIN}"`),
        match: /prompt rejected/,
        notice: /没收到/,
      },
    ];
    for (const [index, variant] of variants.entries()) {
      const calls = { prompt: [], notices: [] };
      const controller = {
        prompt: async (request) => {
          calls.prompt.push(request);
          throw variant.error;
        },
      };
      const { bridge } = makeBridge({
        controller,
        deliverSystemNotice: async (sessionKey, text) => {
          calls.notices.push({ sessionKey, text });
          return { status: 'ok' };
        },
      });
      addRoute(bridge);
      const event = quoteEvent({ messageId: 93101 + index });
      const entry = entryFor(event);
      assert.equal(bridge.tryRouteInbound(entry, { event }), true);
      await bridge.whenIdle();
      assert.equal(calls.prompt.length, 1, `${variant.label} 只调一次 prompt`);
      assert.equal(entry.refs.sessionBridge.state, 'failed');
      assert.match(String(entry.refs.sessionBridge.error), variant.match);
      assert.equal(calls.notices.length, 1);
      assert.match(calls.notices[0].text, /^\[没转出去\]/);
      assert.match(calls.notices[0].text, variant.notice);
      assert.equal(calls.notices[0].text.includes(ORIGIN), false, 'QQ 系统提示里不许露出 session id');
      assert.equal(bridge.stats.failed, 1);
      // 再调一次 tryRouteInbound 模拟重放：不会再 prompt
      bridge.tryRouteInbound(entryFor(event), { event });
      await bridge.whenIdle();
      assert.equal(calls.prompt.length, 1);
      assert.equal(calls.notices.length, 1);
    }
  });

  await check('重启恢复：7 天内仍转；超 7 天加载时清掉路由', async () => {
    const dir = makeDir();
    const storeA = new JsonStore({ dir, debounceMs: 10 });
    const first = makeBridge({ storage: storeA, now: () => NOW });
    addRoute(first.bridge);
    storeA.flush();

    const later = NOW + 6 * 24 * 60 * 60 * 1000;
    const storeB = new JsonStore({ dir, debounceMs: 10 });
    const second = makeBridge({ storage: storeB, now: () => later });
    assert.equal(second.bridge.stats.routes, 1, '重启后从 routes.json 读回路由');
    const event = quoteEvent({ messageId: 94001, text: '重启后还能转' });
    const entry = entryFor(event);
    assert.equal(second.bridge.tryRouteInbound(entry, { event }), true);
    await second.bridge.whenIdle();
    assert.equal(second.calls.prompt.length, 1);
    assert.equal(second.calls.prompt[0].request.sessionId, ORIGIN);
    expectAccepted(entry);
    assert.match(second.calls.prompt[0].request.content[0].text, /^\[六月在 QQ 引用回复你 11:23 发的/);

    const tooLate = NOW + SESSION_BRIDGE_TTL_MS + 1;
    const third = makeBridge({ storage: new JsonStore({ dir, debounceMs: 10 }), now: () => tooLate });
    assert.equal(third.bridge.stats.routes, 0, '超 7 天在加载时清掉');
    const stale = quoteEvent({ messageId: 94002 });
    assert.equal(third.bridge.tryRouteInbound(entryFor(stale), { event: stale }), false);
    assert.equal(third.calls.prompt.length, 0);
  });

  await check('重启时 pending → unknown，不自动重发；重放同一入站也不再 prompt', async () => {
    const dir = makeDir();
    const storeA = new JsonStore({ dir, debounceMs: 10 });
    const first = makeBridge({
      storage: storeA,
      now: () => NOW,
      controller: { prompt: () => new Promise(() => {}) },
    });
    addRoute(first.bridge);
    const event = quoteEvent({ messageId: 94101 });
    assert.equal(first.bridge.tryRouteInbound(entryFor(event), { event }), true);
    const before = JSON.parse(fs.readFileSync(path.join(dir, 'session-bridge', 'routes.json'), 'utf8'));
    assert.equal(before.deliveries[0].state, 'pending', '调 prompt 前 pending 必须先落盘');

    const storeB = new JsonStore({ dir, debounceMs: 10 });
    const second = makeBridge({ storage: storeB, now: () => NOW + 5000 });
    assert.equal(second.bridge.stats.pending, 0);
    assert.equal(second.bridge.stats.unknown, 1);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'session-bridge', 'routes.json'), 'utf8'));
    assert.equal(raw.deliveries[0].state, 'unknown', '重启看到 pending 改为 unknown 并写回');
    const replay = entryFor(event);
    assert.equal(second.bridge.tryRouteInbound(replay, { event }), true);
    await second.bridge.whenIdle();
    assert.equal(second.calls.prompt.length, 0, 'unknown 不自动重发');
    assert.equal(replay.refs.sessionBridge.state, 'unknown');
    assert.equal(second.bridge.stats.duplicates, 1);
  });

  await check('路由上限 2000：超出丢最旧，最新仍能命中', async () => {
    let now = NOW;
    const { bridge, calls } = makeBridge({ now: () => now });
    for (let i = 0; i < SESSION_BRIDGE_MAX_ROUTES + 5; i += 1) {
      now += 1;
      assert.ok(addRoute(bridge, { messageId: `m${i}`, text: `第 ${i} 条` }));
    }
    assert.equal(bridge.stats.routes, SESSION_BRIDGE_MAX_ROUTES);
    const oldEvent = quoteEvent({ quote: 'm0', messageId: 94201 });
    assert.equal(bridge.tryRouteInbound(entryFor(oldEvent), { event: oldEvent }), false, '最旧的已丢');
    const newEvent = quoteEvent({ quote: `m${SESSION_BRIDGE_MAX_ROUTES + 4}`, messageId: 94202 });
    assert.equal(bridge.tryRouteInbound(entryFor(newEvent), { event: newEvent }), true, '最新的还在');
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 1);
  });

  await check('mind.deliver：hub-out.refs 带 originSessionId / replyRoute / message_id；普通外发不带', async () => {
    const records = [];
    const fakeHub = {
      config: { replyGapMs: 0, upstreamSelfId: '3845702023' },
      callUpstream: async () => ({ status: 'ok', retcode: 0, data: { message_id: '555001' } }),
    };
    const mind = new Mind({
      hub: fakeHub,
      timeline: { record: (entry) => records.push(entry) },
      log: () => {},
    });
    const result = await mind.deliver(
      `private:${SUPER}`,
      {
        segments: [{ type: 'text', data: { text: '外发正文' } }],
        text: '外发正文',
        messageType: 'private',
        userId: Number(SUPER),
        external: true,
        source: 'desktop-qq-send',
        originSessionId: ORIGIN,
        replyRoute: true,
      },
      { external: true },
    );
    assert.equal(result.status, 'ok');
    assert.equal(records.length, 1);
    assert.equal(records[0].direction, 'hub-out');
    assert.equal(records[0].refs.originSessionId, ORIGIN);
    assert.equal(records[0].refs.replyRoute, true);
    assert.equal(records[0].refs.message_id, '555001');
    assert.equal(records[0].refs.sessionKey, `private:${SUPER}`);
    assert.equal(records[0].refs.external, true);
    assert.equal(records[0].text.includes(ORIGIN), false, 'session id 不进消息正文');

    const before = records.length;
    await mind.deliver(
      `private:${SUPER}`,
      {
        segments: [{ type: 'text', data: { text: '普通外发' } }],
        text: '普通外发',
        messageType: 'private',
        userId: Number(SUPER),
        external: true,
        source: 'desktop-qq-send',
      },
      { external: true },
    );
    assert.equal(records.length, before + 1);
    assert.equal('originSessionId' in records[before].refs, false);
    assert.equal('replyRoute' in records[before].refs, false);
  });

  await check('external-send：replyRoute 校验、成功记账、默认/失败/dryRun/无 message_id 不记', async () => {
    const sent = [];
    let nextResult = null;
    const mkHub = () => ({
      readonly: false,
      storage: { dir: makeDir() },
      config: {
        agentGroups: { '118384066': {} },
        agentPrivates: { [SUPER]: {} },
        externalSendToken: '',
        externalSendAllow: [],
        externalSendDirs: [],
      },
      buildMessageFrame: ({ message, message_type, group_id, user_id }) => ({
        action: 'send_msg',
        params: { message, message_type, group_id, user_id },
      }),
    });
    const hub = mkHub();
    const mind = {
      deliver: async (sessionKey, candidate, options) => {
        sent.push({ sessionKey, candidate, options });
        return nextResult ?? {
          status: 'ok',
          sentCount: 1,
          total: 1,
          failedAt: null,
          retcode: 0,
          at: Date.now(),
          results: [{ ok: true, messageId: '777001' }],
        };
      },
    };
    const { bridge, calls } = makeBridge({ storage: new JsonStore({ dir: makeDir(), debounceMs: 5 }) });
    const handler = createExternalSendHandler({
      getHub: () => hub,
      getMind: () => mind,
      getBridge: () => bridge,
      log: () => {},
    });
    const reqFor = (method, body) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
      req.method = method;
      req.headers = {};
      return req;
    };
    const resFor = () => {
      const out = { status: 0, body: null };
      return {
        out,
        writeHead(status) {
          out.status = status;
        },
        end(payload) {
          out.body = payload ? JSON.parse(payload) : null;
        },
      };
    };
    const call = async (body) => {
      const res = resFor();
      await handler(reqFor('POST', body), res);
      return res.out;
    };

    // 缺 origin / 类型错 / 格式错 → 400，且没发
    for (const bad of [undefined, null, 123, '', 'oops', `x${ORIGIN}`]) {
      const res = await call({ sessionKey: `private:${SUPER}`, text: 'x', replyRoute: true, ...(bad === undefined ? {} : { originSessionId: bad }) });
      assert.equal(res.status, 400, `bad origin 应 400：${JSON.stringify(bad)}`);
      assert.equal(res.body.ok, false);
    }
    assert.equal(sent.length, 0);

    // 群聊 + replyRoute → 400，即使超管本人
    let res = await call({ sessionKey: 'group:118384066', text: 'x', replyRoute: true, originSessionId: ORIGIN });
    assert.equal(res.status, 400);
    assert.match(res.body.note, /私聊/);
    assert.equal(sent.length, 0);

    // 空 superUsers 的桥：拒绝 replyRoute，不假装可回复
    const disabled = makeBridge({ superUsers: [], storage: new JsonStore({ dir: makeDir(), debounceMs: 5 }) }).bridge;
    const disabledHandler = createExternalSendHandler({ getHub: () => hub, getMind: () => mind, getBridge: () => disabled, log: () => {} });
    {
      const out = resFor();
      await disabledHandler(reqFor('POST', { sessionKey: `private:${SUPER}`, text: 'x', replyRoute: true, originSessionId: ORIGIN }), out);
      assert.equal(out.out.status, 403);
      assert.match(out.out.body.note, /superUsers/);
      assert.equal(sent.length, 0);
    }

    // 成功：candidate 带 originSessionId/replyRoute，外部代发仍 external:true；route 记上
    nextResult = {
      status: 'ok', sentCount: 1, total: 1, failedAt: null, retcode: 0, at: Date.now(),
      results: [{ ok: true, messageId: '777001' }],
    };
    res = await call({
      sessionKey: `private:${SUPER}`,
      text: '来自桌面会话的正文',
      source: 'desktop-qq-send',
      requestId: 'rid-success-1',
      replyRoute: true,
      originSessionId: ORIGIN,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.message_id, '777001');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].candidate.originSessionId, ORIGIN);
    assert.equal(sent[0].candidate.replyRoute, true);
    assert.equal(sent[0].options.external, true);
    assert.equal(sent[0].candidate.text.includes(ORIGIN), false, 'session id 不进 QQ 正文');
    assert.equal(sent[0].candidate.text, '来自桌面会话的正文');
    assert.equal(bridge.stats.routes, 1);
    assert.equal(bridge.stats.hits, 0);
    // 这条外发已被记下：模拟六月引用 777001 回复，能命中源会话
    const q = quoteEvent({ quote: '777001', messageId: 94301, text: '收到，继续' });
    const qEntry = entryFor(q);
    assert.equal(bridge.tryRouteInbound(qEntry, { event: q }), true);
    await bridge.whenIdle();
    assert.equal(calls.prompt.length, 1);
    assert.equal(calls.prompt[0].request.sessionId, ORIGIN);
    expectAccepted(qEntry);

    // requestId 去重重试：直接返回上次结果，不再发也不再记
    res = await call({
      sessionKey: `private:${SUPER}`,
      text: '来自桌面会话的正文',
      source: 'desktop-qq-send',
      requestId: 'rid-success-1',
      replyRoute: true,
      originSessionId: ORIGIN,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.deduped, true);
    assert.equal(sent.length, 1);
    assert.equal(bridge.stats.routes, 1);

    // 不带 replyRoute（即使带了 originSessionId）：行为跟原来一样，不记路由
    const plain = makeBridge({ storage: new JsonStore({ dir: makeDir(), debounceMs: 5 }) });
    const plainHandler = createExternalSendHandler({ getHub: () => hub, getMind: () => mind, getBridge: () => plain.bridge, log: () => {} });
    const plainRes = resFor();
    await plainHandler(reqFor('POST', {
      sessionKey: `private:${SUPER}`, text: '普通消息', requestId: 'rid-plain', originSessionId: ORIGIN,
    }), plainRes);
    assert.equal(plainRes.out.status, 200);
    assert.equal(plainRes.out.body.message_id, '777001');
    assert.equal(sent.length, 2);
    assert.equal('originSessionId' in sent[1].candidate, false, '没有显式 replyRoute:true 不传 originSessionId');
    assert.equal('replyRoute' in sent[1].candidate, false);
    assert.equal(plain.bridge.stats.routes, 0);

    // dryRun：有 replyRoute 也只回帧，不发不记
    const beforeSent = sent.length;
    res = await call({
      sessionKey: `private:${SUPER}`, text: 'dry', dryRun: true, replyRoute: true, originSessionId: ORIGIN, requestId: 'rid-dry',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.dryRun, true);
    assert.equal(res.body.frame.action, 'send_msg');
    assert.equal(sent.length, beforeSent);
    assert.equal(bridge.stats.routes, 1, 'dryRun 不新增路由');

    // 失败：即使结果里带 messageId 也不记（隔离用新的 bridge 更清楚）
    const failedBridge = makeBridge({ storage: new JsonStore({ dir: makeDir(), debounceMs: 5 }) }).bridge;
    const failedHandler = createExternalSendHandler({ getHub: () => hub, getMind: () => mind, getBridge: () => failedBridge, log: () => {} });
    nextResult = {
      status: 'failed', sentCount: 0, total: 1, failedAt: 1, retcode: -1, at: Date.now(),
      results: [{ ok: false, messageId: '777900' }],
    };
    const failedRes = resFor();
    await failedHandler(reqFor('POST', {
      sessionKey: `private:${SUPER}`, text: '失败', replyRoute: true, originSessionId: ORIGIN, requestId: 'rid-fail',
    }), failedRes);
    assert.equal(failedRes.out.status, 502);
    assert.equal(failedRes.out.body.ok, false);
    assert.equal(failedBridge.stats.routes, 0, '失败不记路由');

    // 成功但没有 message_id：不记
    nextResult = {
      status: 'ok', sentCount: 1, total: 1, failedAt: null, retcode: 0, at: Date.now(),
      results: [{ ok: true, messageId: null }],
    };
    const noIdRes = resFor();
    await failedHandler(reqFor('POST', {
      sessionKey: `private:${SUPER}`, text: '无回执号', replyRoute: true, originSessionId: ORIGIN, requestId: 'rid-noid',
    }), noIdRes);
    assert.equal(noIdRes.out.status, 200);
    assert.equal(noIdRes.out.body.ok, true);
    assert.equal(noIdRes.out.body.message_id, null);
    assert.equal(failedBridge.stats.routes, 0, '没有 message_id 不记路由');
  });

  for (const c of checks) {
    if (c.ok) {
      passed += 1;
      cases.push({ name: c.label, ok: true });
    } else {
      cases.push({ name: c.label, ok: false, error: c.error });
    }
  }
})();

await Promise.all(pending);
const failed = cases.filter((c) => !c.ok);
for (const c of cases) {
  if (!c.ok) console.log(`FAIL ${c.name}\n  ${c.error}`);
}
console.log(`session-reply-bridge: ${passed}/${cases.length} passed${failed.length ? `, ${failed.length} failed` : ''}`);
for (const dir of tmpDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理 tmp 失败不影响结果 */
  }
}
process.exitCode = failed.length ? 1 : 0;
