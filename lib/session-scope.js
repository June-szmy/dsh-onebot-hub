/**
 * 当前工具调用所属的枢纽会话（`group:xxx` / `private:xxx`）。
 *
 * 为什么需要：`mind.activeSessionKey` 是**全局一个指针**，同一个进程里两个会话交替跑时，
 * 群那边一开新一轮就会把它改掉；私聊这一轮随后调 `onebot_memory` 之类不带 sessionKey 的
 * 工具，就会把内容写到群里去（2026-11-08 用户反馈的"私聊干活被打断/串台"）。
 *
 * 做法：每一轮在 `sessionScope.run({ sessionKey })` 的异步上下文里跑（见 mind.js 的
 * `pool.wake` 调用点），工具层用 `currentTurnSessionKey()` 取回本轮真正的会话键，
 * 不再依赖那个全局指针。拿不到（不在某一轮里）时返回空串，调用方仍退回旧逻辑。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const sessionScope = new AsyncLocalStorage();

/** 本轮会话键；不在某一轮里（或拿不到）时返回空串。 */
export function currentTurnSessionKey() {
  const store = sessionScope.getStore();
  return String(store?.sessionKey ?? '');
}
