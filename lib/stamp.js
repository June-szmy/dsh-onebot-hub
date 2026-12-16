/**
 * 时间戳渲染（`m34049` 用户要求："所有消息都加上日期和时间"）。
 *
 * 之前消息行只有 `HH:MM`。群聊里最常见的翻车就是**跨天**："08:12 你还在吗"可能是昨天
 * 早上，模型却按刚刚发生来接话，于是接出一条不存在的时间线；更糟的是**开局快照**里
 * 从磁盘读回的旧事（"这些不是刚刚"），只有时分根本看不出隔了几天。现在每一条消息行都带日期。
 *
 * 格式分工：
 *  - `mdhm`（快照/窗口/会话卡这类"摘要行"用）：`MM-DD HH:MM`。
 *  - `mdhms`（**每批新消息的行内**用，2026-12-02 六月要求升秒）：`MM-DD HH:MM:SS`。
 *    升秒的理由：回合在飞时新消息是"下一步才插进来"的，同一分钟里谁先谁后光看 `HH:MM`
 *    分不出来，于是把 B（在我发言之前就到）读成"回了 C"——秒级只给行内，摘要行不加。
 *  - `full`（批头/锚点用）：`YYYY-MM-DD HH:MM`；`fulls` 带秒（`现在` 那个锚点用）。
 *  - `hms`（只给"早于你 03:41:07 那条"这类短标注用）：`HH:MM:SS`。
 *
 * 没有时间戳时一律给 `--`（不再是 `--:--`）：占位的意思没变，但让它一眼就不像时间。
 */

const pad = (n) => String(n).padStart(2, '0');

const dateOf = (ts) => {
  if (!ts) return null;
  const d = ts instanceof Date ? ts : new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** `MM-DD HH:MM`（窗口行、会话卡行、开局快照行）。 */
export const mdhm = (ts) => {
  const d = dateOf(ts);
  if (!d) return '--';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** `MM-DD HH:MM:SS`（每批新消息的行内时间，2026-12-02 起）。 */
export const mdhms = (ts) => {
  const d = dateOf(ts);
  if (!d) return '--';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** `HH:MM:SS`（"现在"与"早于你…"这类短标注）。 */
export const hms = (ts) => {
  const d = dateOf(ts);
  if (!d) return '--';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** `YYYY-MM-DD HH:MM`（批头、会话标题这类需要绝对锚点的地方）。 */
export const full = (ts) => {
  const d = dateOf(ts);
  if (!d) return '--';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** `YYYY-MM-DD HH:MM:SS`（批头的"现在"，带秒）。 */
export const fulls = (ts) => {
  const d = dateOf(ts);
  if (!d) return '--';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
