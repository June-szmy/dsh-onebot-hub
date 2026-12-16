/**
 * onebot_memory 回执的改动清单（2026-12-16 六月定，回执瘦身）。
 *
 * 以前回执把 `active.list` 与 `long_term_list` 整张表吐回去（长期记忆 200+ 条、
 * 每条 80 字 ≈ 2 万字符）——每写一次记忆就白吃一整张表。现在只对比写入前后两份
 * 列表，给出**这次真正改动**的条目与它们的最新序号；没列出的号没变。
 *
 * 另回一个 `shifted`：删 / 结算 / 种类间前插会让幸存条目的序号整体前移——
 * 那时模型手里的旧表作废，调用方据此重发整份静态上下文（`mind.forgetStaticContext`）。
 * `after === null`（写完重取失败）时只回 `changed: {}`，不瞎猜。
 *
 * ⚠️ 必须在 `applyMemoryOps` **之前**调 `captureReceiptState` 拍下 before：
 * `store.all()` 与 `snapshot.blocks` 里是同一批**可变对象**，store.modify 会原地改
 * 它们——写完再取 before 就只剩改后的文本，`modify` 检不出来（探针实测踩过）。
 */

const brief80 = (text) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};

const activeRow = (e, i) => ({
  index: i,
  id: e.id,
  kind: e.kind,
  origin: e.originScope,
  text: String(e.text ?? ''),
  participants: Array.isArray(e.participants) ? e.participants : null,
  sensitive: e.sensitive === true,
});
const memoryRow = (e, i) => ({
  index: i,
  id: e.id,
  text: String(e.text ?? ''),
  scope: e.scope ?? null,
  relatedUsers: Array.isArray(e.relatedUsers) ? e.relatedUsers : null,
  archive: Array.isArray(e.archive) && e.archive.length ? e.archive : null,
  sensitive: e.sensitive === true,
});

/** 把 store/snapshot 里的可变条目拍成一份纯数据快照（只取对比/展示要用的字段）。 */
export function captureReceiptState({ active = [], longTerm = [], shortTerm = [] } = {}) {
  return {
    active: (Array.isArray(active) ? active : []).map(activeRow),
    longTerm: (Array.isArray(longTerm) ? longTerm : []).map(memoryRow),
    shortTerm: (Array.isArray(shortTerm) ? shortTerm : []).map(memoryRow),
  };
}

/** 前后两份列表按 id 对齐：新增 / 改动 / 消失（被删、被结算、或改到本会话看不见了）。 */
function diffRows(beforeRows, afterRows, toRow, keyOf) {
  const beforeById = new Map(beforeRows.map((r) => [String(r.id), r]));
  const afterById = new Map(afterRows.map((r) => [String(r.id), r]));
  const out = [];
  for (const r of afterRows) {
    const prev = beforeById.get(String(r.id));
    if (!prev) out.push({ change: 'added', ...toRow(r) });
    else if (keyOf(prev) !== keyOf(r)) out.push({ change: 'modified', ...toRow(r) });
  }
  for (const r of beforeRows) {
    if (!afterById.has(String(r.id))) out.push({ change: 'removed', wasIndex: r.index, id: r.id, text: brief80(r.text) });
  }
  return out;
}

/** 幸存条目的序号有没有变（删除 / 结算 / 种类间插入都会让后面的号前移）。 */
function indexShifted(beforeRows, afterRows) {
  const idx = new Map(afterRows.map((r) => [String(r.id), r.index]));
  return beforeRows.some((r) => idx.has(String(r.id)) && idx.get(String(r.id)) !== r.index);
}

const activeToRow = (r) => ({ index: r.index, id: r.id, kind: r.kind, origin: r.origin, text: brief80(r.text) });
const activeKey = (r) => JSON.stringify([r.kind, r.origin, r.text, r.participants, r.sensitive]);
const memToRow = (r) => ({ index: r.index, id: r.id, text: brief80(r.text), ...(r.archive ? { archive: r.archive } : {}) });
const memKey = (r) => JSON.stringify([r.text, r.scope, r.relatedUsers, r.archive, r.sensitive]);

/**
 * @param {{before?:object|null, after?:object|null}} input 两份 `captureReceiptState` 产物。
 * @returns {{changed:{active?:Array,long_term?:Array,short_term?:Array}, shifted:boolean, staticShifted:boolean}}
 */
export function buildReceiptChanges({ before = null, after = null } = {}) {
  if (!before || !after) return { changed: {}, shifted: false, staticShifted: false };
  const activeChanged = diffRows(before.active ?? [], after.active ?? [], activeToRow, activeKey);
  const longChanged = diffRows(before.longTerm ?? [], after.longTerm ?? [], memToRow, memKey);
  const shortChanged = diffRows(before.shortTerm ?? [], after.shortTerm ?? [], memToRow, memKey);

  const activeShifted = indexShifted(before.active ?? [], after.active ?? []);
  // `active` 属于每轮必发的动态块，只有 `longTerm`/`shortTerm`（静态块）的序号漂移才需要重发整份静态上下文。
  const staticShifted =
    indexShifted(before.longTerm ?? [], after.longTerm ?? [])
    || indexShifted(before.shortTerm ?? [], after.shortTerm ?? []);
  const shifted = activeShifted || staticShifted;

  const changed = { active: activeChanged, long_term: longChanged };
  if (shortChanged.length) changed.short_term = shortChanged;
  return { changed, shifted, staticShifted };
}
