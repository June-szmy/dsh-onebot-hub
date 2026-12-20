/**
 * Created by Zhili
 * Executive Produced by June
 *
 * 引用号（quote_ref）：模型引用消息时只认 hub 自己发的 `t…` 号，不再自己抄上游的
 * `message_id`。
 *
 * 为什么改：QQ 的 message_id 是十几位数字，和 QQ 号、群号长得一样——模型从
 * `onebot_timeline` 里抄一次就可能手滑抄成另一个会话的数字，或者把某人的 QQ 号当引用 id。
 * 旧解析器对「≥8 位、查不到时间线」的号还原样放行，客户端只能显示「原消息已过期」。
 * 现在每条进上下文的消息行尾都带一个由时间线 id 来的引用号：模型只抄眼前这一行的号，
 * hub 拿它反查真正的 message_id，并核对会话、时效与可选的原文摘录。
 */

import { displayActor } from './names.js';
import { mdhms } from './stamp.js';
import { flatBreaks } from './text.js';

/**
 * 引用号的有效期。超过它的旧消息仍然留在上下文中，但不再挂引用号，解析时也拒绝。
 *
 * 这是保守上限，不是 QQ 客户端过期时间的承诺——客户端何时把引用显示成「原消息已过期」
 * 没有我们能依赖的公开口径。旧消息宁可不引，比发一条客户端认不出的引用好。
 */
export const QUOTE_REF_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** 回执里的被引消息摘要最多带几个字。 */
export const QUOTE_TARGET_PREVIEW_CHARS = 30;

/** 引用号就是时间线内部 id（`t` + base36），不是上游 message_id。 */
export const isQuoteRef = (value) => /^t[a-z0-9]+$/i.test(String(value ?? '').trim());

const refEntryOf = (entry) => (entry?.live && typeof entry.live === 'object' ? entry.live : entry);

/**
 * 这条消息现在能不能给引用号；能给就返回 `t…`，否则空串。
 *
 * 条件：① 有时间线内部 id 且形状是 t…；② 已经拿到上游 message_id（下游 bot 的
 * action 记录没有 message_id，引不了）；③ 在时效内。会话归属由 `resolveQuoteRef` 再核。
 *
 * @param {object} entry 时间线条目或批条目（批条目可能把真身挂在 `live` 上）
 * @param {{now?:number,maxAgeMs?:number}} [opts]
 */
export function quoteRefOf(entry, { now = Date.now(), maxAgeMs = QUOTE_REF_MAX_AGE_MS } = {}) {
  const live = refEntryOf(entry) ?? {};
  const id = String(live?.id ?? entry?.id ?? '').trim();
  if (!isQuoteRef(id)) return '';
  const mid = live?.refs?.message_id ?? entry?.refs?.message_id;
  if (mid === undefined || mid === null || String(mid).trim() === '') return '';
  const ts = Number(live?.ts ?? entry?.ts ?? 0);
  if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && ts > 0 && now - ts > maxAgeMs) return '';
  return id;
}

/** 行尾的引用号标签（带前导空格）；不能引用时是空串。 */
export function quoteRefTag(entry, opts = {}) {
  const ref = quoteRefOf(entry, opts);
  return ref ? ` 〔引用号 ${ref}〕` : '';
}

/**
 * 出站图片/语音的占位文本本身以 `〔t…〕` 结尾（`mind.deliver` 为 m26901 塞的）。
 * 现在行尾统一由 `quoteRefTag` 挂「引用号」，渲染时把旧的内嵌号摘掉，免得同一行
 * 出现两次同一个 id。只摘与本条 id 完全相同的结尾，正文没提过 id 就原样不动。
 */
export function stripCarrierRef(entry, text, opts = {}) {
  const ref = quoteRefOf(entry, opts);
  const body = String(text ?? '');
  if (!ref) return body;
  const suffix = `〔${ref}〕`;
  if (!body.endsWith(suffix)) return body;
  return body.slice(0, -suffix.length).trimEnd();
}

/** 取被引消息的短摘要（回执用）。`text` 只留开头，别把整条长消息又灌回去。 */
export function quoteTargetView(entry) {
  const e = entry?.live && typeof entry.live === 'object' ? entry.live : entry;
  if (!e || typeof e !== 'object') return null;
  const raw = flatBreaks(String(e.text ?? '')).trim();
  const chars = [...raw];
  const text = chars.length > QUOTE_TARGET_PREVIEW_CHARS
    ? `${chars.slice(0, QUOTE_TARGET_PREVIEW_CHARS).join('')}…`
    : raw;
  return {
    ref: String(e.id ?? ''),
    who: e.direction === 'hub-out' ? '我' : displayActor(e.actor ?? {}, '某人'),
    at: mdhms(e.ts),
    text: text || '（无文字）',
  };
}

/** 回执里那句人能读懂的引用对象。 */
export function describeQuoteTarget(target) {
  if (!target) return '';
  return `引用 → ${target.who} · ${target.at}：${target.text}（${target.ref}）`;
}
