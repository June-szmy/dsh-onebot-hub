/**
 * 定时任务（`onebot_task`）——宿主管时钟，hub 只记"到点叫醒谁"。
 *
 * 三条职责刻意不重叠：
 *  1. 宿主 `schedule` 服务只知道**什么时候**响（cron/daily/every 都是它的活，我们一行不写）；
 *  2. hub 只知道**哪个任务叫醒哪个会话**（`tasks.json`）；
 *  3. 被叫醒的那个 agent 才知道**该说什么**（它有自己的记忆与上下文）。
 *
 * 中间必须有一个"总机会话"（`task:hub`），因为宿主的排期是**绑在某个 sessionId 上**的：
 * 直接把任务绑在群会话上，那个群就再也回收不掉（上下文会一直涨到顶）。所以中间人是一条
 * 永不回收、但**没有任何记忆**的会话：它每次被叫起来只做一件事——把 id 丢回给 hub（`fire`）。
 *
 * 为什么不自己写定时器：宿主的 schedule 已经做了持久化、错过不补、时区、频率闸，
 * 再写一套只会多一个会漏的地方（v6 提过、被否掉，v9 定案用宿主）。
 */

import { sessionAllowlistOff } from './agent/policy.js';

/** 总机会话的会话键；它不在任何白名单里，也不进会话目录。 */
export const TASK_SESSION_KEY = 'task:hub';
/** 新建总机会话时给它的名字（会话列表里看得见，便于一眼认出）。 */
export const TASK_SESSION_NAME = 'onebot-hub::tasks';
/** 每个会话最多排多少条活动任务。宿主管线本身不限，这是防"模型给自己排了一百条"。 */
export const MAX_TASKS = 50;
/** `every:` 的最短间隔（秒）。宿主对更密的排期会回 `frequency_too_high`，我们提前拦下并说清楚。 */
export const MIN_EVERY_SECONDS = 60;
/** 同一个任务在这个窗口内第二次 `fire` 视为重复（重置换会话时新旧排期可能各触发一次）。 */
// fire 最多等这么久就要叫醒结果，超了按已投递（排队中）返回（`m36117`）。
const WAKE_ASYNC_MS = 8000;
const FIRE_DEDUPE_MS = 60_000;
/**
 * 「还没到点」的容忍窗口（2026-11-22 修）。
 *
 * 枢纽是从会话事件里认出"提醒"的，一旦认错就会把**还没到点**的一次性任务直接投出去：
 * 真机案例是标的 `2026-11-23 00:00` 的写日记任务，建完 6 分钟就被叫醒投进私聊。
 * 提前不到一分钟的（宿主叫醒的抖动、时钟误差）照常放行，再早就当误触发丢掉。
 */
const EARLY_GATE_MS = 60_000;
const TITLE_MAX = 40;
const PROMPT_MAX = 500;
/**
 * 两次向宿主对账的最小间隔。
 *
 * `list()` 会顺手对一次账，而模型一轮里可能连调好几次 `list`；宿主 `catalog()` 是一次域读，
 * 不贵但也没必要每次都跑。3 秒够挡住同一轮里的连调，又不会让"刚删完再 list"看到旧状态。
 */
const SYNC_MIN_INTERVAL_MS = 3000;

const DEFAULT_TZ = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();

const fail = (error) => ({ ok: false, error });
const ok = (data = {}) => ({ ok: true, ...data });

/**
 * 把"叫醒的结果"说成一句人话，直接落进任务记录的 `lastResult`。
 *
 * 以前超时分支只写「已投递」——听起来像成功，其实只代表"叫醒请求发出去了"，
 * 到底说没说、说了几条完全看不出来（2026-11-09「六点喊隐看比赛」就这样被误判成没发，
 * 实际 06:00:08 已经 `sent` 且带 at 段）。现在两条路径（同步拿到结果 / 超时后异步补写）
 * 用同一个口径记账：说了 N 条 / 静默 / 失败原因。
 */
function wakeResultLabel(r) {
  if (!r) return '已投递，结果待回写';
  if (r.woke === false) return `失败：${r.reason ?? '没叫醒'}`;
  if (r.sentCount !== undefined && r.sentCount !== null && Number.isFinite(Number(r.sentCount))) {
    const sent = Math.max(0, Math.floor(Number(r.sentCount)));
    return sent > 0 ? `说了 ${sent} 条` : '静默';
  }
  const replyText = typeof r.reply === 'string' ? r.reply.trim() : '';
  const sent =
    Number(r?.delivered?.sentCount ?? 0)
    || Number(r?.reply?.parts?.length ?? 0)
    || (r?.reply && typeof r.reply === 'object' ? 1 : 0)
    || (replyText && replyText !== '（未回复）' ? 1 : 0);
  return sent > 0 ? `说了 ${sent} 条` : '静默';
}

/**
 * 删一条宿主排期。
 *
 * 宿主 0.2.x 的 schedule 服务**没有** `delete(request)` 了，删条走
 * `edit({id, action:'delete'})`，返回 `{id, deleted:true}`；找不到返回 `{id, code:'schedule_not_found'}`
 * （幂等，按成功算）。老版本还留着 `delete({sessionId, id})`，一起兼容。
 */
async function deleteScheduleOf(svc, id, sessionId) {
  const key = String(id ?? '').trim();
  if (!key || !svc) return false;
  if (typeof svc.edit === 'function') {
    const r = await svc.edit({ id: key, action: 'delete' });
    return r?.deleted === true || String(r?.code ?? '') === 'schedule_not_found';
  }
  if (typeof svc.delete === 'function') {
    const r = await svc.delete({ sessionId, id: key });
    return r?.deleted === true || String(r?.code ?? '') === 'schedule_not_found';
  }
  return false;
}

/** 现在几点（注入时间便于测试；不传就是真实时钟）。 */
const nowOf = (at) => (Number.isFinite(Number(at)) ? Number(at) : Date.now());

/**
 * 解析 `when` 小语法。**只认四种**——多一种写法，模型选错的概率就多一分（定案 v9）。
 *
 * `at:2026-11-01T08:00` / `after:3600`（秒） / `every:600`（秒） / `every:daily@08:00`
 *
 * 返回 `{ok:true, when:{kind,...}, host:{timing}, label}`——`timing` 是宿主 0.2.x 的
 * `ScheduleTiming`（`{kind, <匹配的选择器>}`）形状，`create()` 只认这一个字段，
 * 校验失败返回 `{ok:false, error}`（文案直接给模型看，所以要说清错在哪）。
 */
export function parseWhen(raw, at) {
  const text = String(raw ?? '').trim();
  if (!text) return fail('when 没写。四种写法：at:2026-11-01T08:00 / after:3600 / every:600 / every:daily@08:00');
  const now = nowOf(at);
  const m = /^(at|after|every)\s*:\s*(.+)$/i.exec(text);
  if (!m) return fail(`when 看不懂：「${text}」。只认四种写法：at:2026-11-01T08:00 / after:3600 / every:600 / every:daily@08:00`);
  const head = m[1].toLowerCase();
  const tail = m[2].trim();

  if (head === 'at') {
    const ts = Date.parse(tail.includes('T') || /[zZ]|[+-]\d\d:?\d\d$/.test(tail) ? tail : tail.replace(' ', 'T'));
    if (!Number.isFinite(ts)) return fail(`at: 后面的时间看不懂：「${tail}」。写成 2026-11-01T08:00`);
    if (ts <= now) return fail(`at: 那个时刻已经过去了（${new Date(ts).toLocaleString('zh-CN')}）。要现在之后的时间`);
    // 宿主 `at` 既收 ISO 字符串也收 `{date,time,time_zone}`；ISO 串带 Z，绝对时刻没有歧义，最稳
    return ok({ when: { kind: 'at', ts }, host: { timing: { kind: 'at', at: new Date(ts).toISOString() } }, label: labelAt(ts) });
  }
  if (head === 'after') {
    const sec = Number(tail);
    if (!Number.isFinite(sec) || sec <= 0) return fail(`after: 后面要写秒数，例如 after:3600`);
    return ok({ when: { kind: 'after', seconds: sec }, host: { timing: { kind: 'after', after_seconds: Math.round(sec) } }, label: labelAfter(sec) });
  }
  // every:*（含 every:daily@08:00）
  const daily = /^daily\s*@\s*(\d{1,2}):(\d{2})$/i.exec(tail);
  if (daily) {
    const hh = Number(daily[1]);
    const mm = Number(daily[2]);
    if (hh > 23 || mm > 59) return fail(`every:daily 的时刻不合法：「${tail}」。写成 08:00 这种`);
    const time = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    // 宿主 daily.time 要求 HH:mm:ss（带秒），内部 when.time 仍留 HH:mm 给 encodeWhen 还原
    return ok({ when: { kind: 'daily', time }, host: { timing: { kind: 'daily', daily: { time: `${time}:00`, time_zone: DEFAULT_TZ } } }, label: `每天 ${time}` });
  }
  const sec = Number(tail);
  if (!Number.isFinite(sec) || sec <= 0) return fail(`every: 后面要写秒数，或者 every:daily@08:00`);
  if (sec < MIN_EVERY_SECONDS) {
    return fail(`every: 最短 ${MIN_EVERY_SECONDS} 秒（宿主对更密的排期会拒）。要更频繁就排多条，但那样每次到点都是一次模型调用`);
  }
  return ok({ when: { kind: 'every', seconds: Math.round(sec) }, host: { timing: { kind: 'every', every_seconds: Math.round(sec) } }, label: labelEvery(sec) });
}

/** 给人看的一句话节奏（`list` 与提醒帧都用它，两处必须是同一句话）。 */
export function whenLabel(when) {
  if (!when) return '';
  if (when.kind === 'at') return labelAt(Number(when.ts));
  if (when.kind === 'after') return labelAfter(Number(when.seconds));
  if (when.kind === 'daily') return `每天 ${when.time}`;
  if (when.kind === 'every') return labelEvery(Number(when.seconds));
  return '';
}

function labelAt(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function labelAfter(sec) {
  if (sec < 3600) return `${Math.round(sec / 60) || 1} 分钟后`;
  if (sec < 86400) return `${Math.round(sec / 3600)} 小时后`;
  return `${Math.round(sec / 86400)} 天后`;
}

function labelEvery(sec) {
  if (sec < 3600) return `每 ${Math.round(sec / 60) || 1} 分钟`;
  if (sec < 86400) return `每 ${Math.round(sec / 3600)} 小时`;
  return `每 ${Math.round(sec / 86400)} 天`;
}

/** `group:833194406` / `private:945126014` —— 只认这两种，别的写法说明调用处自己写错了。 */
export function parseTarget(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return fail('target 要写成 group:<群号> 或 private:<QQ号>');
  const m = /^(group|private)\s*:\s*(\d{3,})$/i.exec(text);
  if (!m) return fail(`target 看不懂：「${text}」。写成 group:833194406 或 private:945126014`);
  return ok({ target: `${m[1].toLowerCase()}:${m[2]}` });
}

/** 目标是否在这份配置的会话名单里（官方上游时名单不生效，那就一律允许）。 */
export function targetAllowed(config, target) {
  if (!target) return false;
  if (sessionAllowlistOff(config)) return true;
  const [kind, id] = String(target).split(':');
  const table = kind === 'group' ? config?.agentGroups : config?.agentPrivates;
  return Boolean(table && table[id]);
}

/**
 * 任务表 + 总机会话。落盘走 hub 的 `JsonStore`（`data/tasks.json`）。
 *
 * 一条记录的字段：
 * ```
 * { id, title, prompt, when:{kind,...}, target, createdBy,
 *   sessionId, scheduleId, active, lastAt, lastResult, fireCount }
 * ```
 * `fireCount` 同时是 `resetEvery` 的计数器；`lastResult` 只有四种：`静默` / `说了 N 条` / `失败：…`，
 * 以及等待回写的过渡态 `已投递，结果待回写`（8 秒没等到结果时先这么记，落地后补成前三者之一）。
 */
/**
 * 判断"调用者是不是总机会话"。
 *
 * 不能拿会话键直接比：宿主给 agent 的 id 是 `onebot-hub:task%3Ahub.a<激活码>` 这种带后缀的
 * 编码串（`m36229`：真机上 `fire` 就是因为只比 `onebot-hub:tasks` 而被判成外部会话，
 * 中间人当场失败、改用别的路子叫醒，硬是把提醒拖晚了两分多钟）。
 * 所以三种都认：裸会话键、编码串里解出来的 `task:hub`、以及记录里那个真身 sessionId。
 */
export function isTaskSession(ids, currentSessionId) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((v) => String(v ?? '').trim()).filter(Boolean);
  const decode = (v) => {
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };
  for (const raw of list) {
    if (raw === TASK_SESSION_KEY) return true;
    if (currentSessionId && raw === currentSessionId) return true;
    if (decode(raw).includes(TASK_SESSION_KEY)) return true;
    if (raw.includes('task%3Ahub')) return true;
  }
  return false;
}

/**
 * 从会话事件里认出宿主注入的定时提醒，取出 `schedule_id`。
 *
 * 形态（真机日志 `m36229`）：`agent/inbox/spliced` 与随后的 `user/message`，
 * 正文以 `[SCHEDULE REMINDER]` 开头，里面一行 `schedule_id_json: "schedule-…"`。
 * 周期任务（`rrule`）一次到点走的是 `[SCHEDULE REMINDER BATCH]` + `reminders_json`（数组）。
 *
 * **必须只认投递，不认变更**（2026-22 真机事故）：宿主还有第三种通知
 * `[SCHEDULE CHANGE]`——「这条排期在会话外被改/删了，这不是投递、不需要动作」。
 * 它同样带 `schedule_id_json`，原来的判定只要看见这个字段就当提醒，
 * 于是新建或删除排期的那一刻，hub 立刻把**还没到点**的任务投进了私聊：
 * 标的 `2026-11-23 00:00` 的「写日记 11-22」，建完 6 分钟就在 11-22 00:06 响了；
 * 下一条建完约 2 分钟又响了一次。所以这里先排除 CHANGE，再按投递的两种形态取 id。
 */
export const scheduleReminderOf = (event) => {
  const type = String(event?.type ?? '');
  if (type !== 'agent/inbox/spliced' && type !== 'user/message') return null;
  const texts = [];
  const push = (v) => {
    if (typeof v === 'string') texts.push(v);
  };
  const walk = (v, depth = 0) => {
    if (depth > 8 || v == null) return;
    if (typeof v === 'string') return push(v);
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    if (typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) {
        if (k === 'schedule_id_json' && typeof item === 'string') texts.push(`schedule_id_json: ${item}`);
        if (k === 'reminders_json' && typeof item === 'string') texts.push(`reminders_json: ${item}`);
        walk(item, depth + 1);
      }
    }
  };
  walk(event?.data);
  const joined = texts.join('\n');
  // 变更通知（改/删排期）不是投递：正文自己都写着 "not a delivery of the task"。
  if (joined.includes('SCHEDULE CHANGE')) return null;
  if (!joined.includes('SCHEDULE REMINDER')) return null;
  // 周期任务：一次到点可能带多条，逐条取 id。
  const batch = /reminders_json["']?\s*:\s*["']?(\[[^\n]*)/.exec(joined);
  if (batch) {
    const ids = [];
    const rx = /"schedule_id"\s*:\s*"([\w:.-]+)"/g;
    let hit;
    while ((hit = rx.exec(batch[1])) !== null) ids.push(hit[1]);
    if (ids.length) return { scheduleId: ids[0], scheduleIds: ids };
  }
  const m = /schedule_id_json["']?\s*:\s*["']?([\w:.-]+)/.exec(joined);
  return m ? { scheduleId: m[1], scheduleIds: [m[1]] } : null;
};

export class TaskStore {
  #tasks = [];
  #sessionId = '';
  #fired = new Map(); // 任务 id → 上次 fire 的时间戳（去重）
  #busy = false;
  /** 上一次向宿主对账的时间 / 结果（`list()` 会顺手对一次，别在一轮里反复打宿主）。 */
  #syncedAt = 0;
  #lastSync = { synced: false, changed: 0, notes: [] };

  /**
   * @param {{storage:object, hub:object, log?:Function, resetEvery?:number}} opts
   *   `storage` 是 hub 的 `JsonStore`；`hub` 用来取 `mind` / `hostRef` / `scheduleSvc` / `config`。
   */
  constructor({ storage, hub, log, resetEvery = 0 } = {}) {
    this.storage = storage ?? null;
    this.hub = hub ?? null;
    this.log = log ?? (() => {});
    this.resetEvery = Math.max(0, Math.floor(Number(resetEvery) || 0));
  }

  get sessionKey() {
    return TASK_SESSION_KEY;
  }

  get sessionId() {
    return this.#sessionId;
  }

  /** 活动任务的同步快照（内部用：`create()` 的数量闸不能 await）。 */
  #activeTasks() {
    return this.#tasks.filter((t) => t.active);
  }

  /**
   * 这条任务"该在什么时候响"（毫秒，取不到返回 `NaN`）。
   *
   * 优先 `when.ts`（一次性的 `at` 任务，`parseWhen` 就把绝对毫秒算好了）；
   * 周期任务没有 `ts`，退回宿主回写的 `nextAt`（`syncFromHost` 按 `scheduledAt` 对齐，
   * 宿主每次投递后会把它推进到下一次）。两者都拿不到就没法判，交给调用方放行。
   */
  #dueAtOf(task) {
    const ts = Number(task?.when?.ts);
    if (Number.isFinite(ts) && ts > 0) return ts;
    const parsed = Date.parse(String(task?.nextAt ?? ''));
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  /**
   * 活动任务条数（**不对账**，纯读内存）。
   *
   * 给启动期那种"同步当场要用、又不能 await"的判断用（`index.js` 里决定要不要先把总机会话
   * 起来）。要准数就 `await list()`，它会先跟宿主对一次。
   */
  activeCount() {
    return this.#activeTasks().length;
  }

  /**
   * 活动任务的只读快照。
   *
   * **会先向宿主对一次账**（2026-11-19 修）：hub 的 `active` 以前只在 `create` 时设 true，
   * 之后再没地方改它——宿主把一次性任务标成 `ended`/`inactive` 之后，hub 永远不知道，
   * 于是 `list` 里堆了一串早就响过、宿主已经结束的任务（实测 24 条里 20 条是这种僵尸）。
   * 现在每次取清单都先跟宿主 `catalog()` 对齐一次状态与 `fireCount`。
   */
  async list() {
    await this.syncFromHost();
    return this.#activeTasks().map((t) => ({ ...t }));
  }

  /** 全部任务（含已被宿主标成结束的一次性任务，`list({all:true})` 用）。同样先对账。 */
  async all() {
    await this.syncFromHost();
    return this.#tasks.map((t) => ({ ...t }));
  }

  /**
   * 把本地账本与宿主 `schedule` 服务对齐（**宿主是唯一真账**）。
   *
   * 为什么只能靠宿主：任务能不能再响、响过几次，全由宿主那侧的 `status` 与
   * `deliveryHistory` 决定；hub 只是转述者。以前 hub 拿"自己记的 active"当真，结果是
   * `list` 全是僵尸、`fireCount` 还因为"先记待回写再补结果"数了两遍。
   *
   * 三条对齐规则：
   *  1. 宿主有、状态非 `active` → 本地 `active=false`（一次性任务响过就该结束）；
   *  2. 宿主没有这条 `scheduleId` → 本地 `active=false`，`lastResult` 记「宿主已无此排期」；
   *  3. `fireCount` 按宿主 `deliveryHistory.records.length` 校准；`lastAt` 取 `lastDelivery.deliveredAt`。
   *     宿主历史被裁剪过（`earlierRecordsPruned`）时只往上抬，不往下压——否则老任务的轮换计数会被打回去。
   *
   * 只读宿主、只写本地账本；任何一步拿不到都当"这次对不上"跳过，绝不抛错打断调用方。
   *
   * @returns {Promise<{synced:boolean, changed:number, notes:string[]}>}
   */
  async syncFromHost({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - this.#syncedAt < SYNC_MIN_INTERVAL_MS) return this.#lastSync;
    const svc = this.hub?.scheduleSvcOf?.() ?? this.hub?.scheduleSvc ?? null;
    const result = { synced: false, changed: 0, notes: [] };
    if (typeof svc?.catalog !== 'function') {
      result.reason = '宿主没有 catalog()（版本太老？）';
      this.#syncedAt = now;
      this.#lastSync = result;
      return result;
    }
    let rows;
    try {
      rows = await svc.catalog();
    } catch (err) {
      result.reason = `读宿主排期失败：${err?.message ?? err}`;
      this.#syncedAt = now;
      this.#lastSync = result;
      return result;
    }
    if (!Array.isArray(rows)) {
      result.reason = '宿主 catalog() 返回的不是数组';
      this.#syncedAt = now;
      this.#lastSync = result;
      return result;
    }
    const byId = new Map();
    for (const row of rows) {
      const key = String(row?.id ?? '');
      if (key) byId.set(key, row);
    }
    for (const task of this.#tasks) {
      const scheduleId = String(task.scheduleId ?? '');
      const row = scheduleId ? byId.get(scheduleId) : null;
      if (!row) {
        if (task.active !== false) {
          task.active = false;
          task.lastResult = '宿主已无此排期（可能被删或已清理）';
          result.changed += 1;
          result.notes.push(`[孤儿] ${task.title}`);
        }
        continue;
      }
      const hostActive = String(row.status ?? '') === 'active';
      if (hostActive !== (task.active !== false)) {
        task.active = hostActive;
        result.changed += 1;
        result.notes.push(`[状态] ${task.title}: ${hostActive ? '恢复为进行中' : `宿主已 ${row.status}`}`);
      }
      const history = row.deliveryHistory;
      const deliveries = Array.isArray(history?.records) ? history.records.length : 0;
      const pruned = history?.earlierRecordsPruned === true;
      const hostCount = pruned ? Math.max(Number(task.fireCount) || 0, deliveries) : deliveries;
      if ((Number(task.fireCount) || 0) !== hostCount) {
        result.notes.push(`[计数] ${task.title}: 本地 ${Number(task.fireCount) || 0} → 宿主 ${hostCount}`);
        task.fireCount = hostCount;
        result.changed += 1;
      }
      const deliveredAt = row?.lastDelivery?.deliveredAt;
      if (deliveredAt) {
        const at = Date.parse(deliveredAt);
        if (Number.isFinite(at) && at !== Number(task.lastAt)) task.lastAt = at;
      }
      const nextAt = String(row?.scheduledAt ?? '');
      if (nextAt && nextAt !== task.nextAt) task.nextAt = nextAt;
    }
    if (result.changed) this.#save();
    result.synced = true;
    this.#syncedAt = now;
    this.#lastSync = result;
    if (result.changed) this.log?.(`定时任务对账：${result.changed} 处变更（${result.notes.slice(0, 5).join('；')}${result.notes.length > 5 ? ' …' : ''}）`);
    return result;
  }

  /** 从盘上读回来。没有文件时什么都不做（第一次建任务时才落盘）。 */
  load() {
    const raw = this.storage?.read?.('tasks', null) ?? null;
    const tasks = Array.isArray(raw?.tasks) ? raw.tasks : [];
    // 老版本（`<03a7f6d`）把带激活后缀的 id 存进来了：那时 pin 没生效，id 每次唤醒都换。
    // 读回来时把 `.a…` 后缀去掉——总机会话本来就该钉在一个固定 id 上，后缀是"每次都换"的残留。
    this.#sessionId = String(raw?.sessionId ?? '')
      .trim()
      .replace(/\.a[0-9a-z]{4,}$/i, '');
    this.#tasks = tasks.filter((t) => t && typeof t === 'object' && t.id).map((t) => ({ ...t, active: t.active !== false }));
    // 读盘之后立刻对一次账（不等下一次 `list`）：启动时就把历史僵尸清掉，
    // 免得 `index.js` 里"有任务就起来总机会话"的判断被一串早结束的任务骗到。
    void this.syncFromHost({ force: true });
    return { tasks: this.#tasks.length, sessionId: this.#sessionId };
  }

  #save() {
    this.storage?.write?.('tasks', { v: 1, sessionId: this.#sessionId, tasks: this.#tasks });
  }

  /**
   * 保证总机会话存在，并把它**钉在记录里的 sessionId 上**。
   *
   * 为什么必须钉：宿主的排期绑 sessionId。hub 平时的会话 id 每次激活都会换（带 `.a<时间戳>` 后缀），
   * 那样重启一次所有排期就全指向一个没人用的会话——到点会由宿主**另起一个** agent 去跑，
   * 既没有我们的工具，也没有我们的 guidance，中间人就哑了。
   *
   * 所以总机用固定 id，且**跨重启复用**（id 存在 `tasks.json` 里）。
   */
  async ensureSession() {
    if (!this.#sessionId) {
      // 第一次：用固定 id（不带激活后缀）。轮换另起 `.r<N>`，见 `#rotate()`。
      this.#sessionId = 'onebot-hub:tasks';
      this.#save();
    }
    const pinned = this.hub?.hostRef?.pinSessionId?.(TASK_SESSION_KEY, this.#sessionId);
    await this.hub?.mind?.ensureAgent?.(TASK_SESSION_KEY);
    // 钉不住就得知道：宿主那边真身（可能带 `.a…` 后缀）与我们记的不一致时，排期会绑到空会话，
    // 到点一声不响。真踩过（`m35955`：`hub.hostRef` 没挂上，pin 被 `?.` 吃掉），所以这里
    // 一律读回真身并**以真身为准**——哪怕它每次激活都在变，至少这一次是通的。
    const live = this.hub?.hostRef?.sessionIdOf?.(TASK_SESSION_KEY) ?? null;
    if (live && live !== this.#sessionId) {
      this.log?.(`总机会话 id 与宿主对不上：记的 ${this.#sessionId}，宿主的 ${live}；按宿主的来`);
      this.#sessionId = live;
      this.#save();
    } else if (!pinned) {
      this.log?.('总机会话 id 没钉住（宿主没给 pinSessionId？），重启后排期可能指向旧会话');
    }
    return this.#sessionId;
  }

  /** 把本轮"到这里结束了"落到一条任务的记录上（`run` / `fire` 共用）。 */
  #note(id, result, { count = true } = {}) {
    const task = this.#tasks.find((t) => t.id === id);
    if (!task) return null;
    task.lastAt = Date.now();
    task.lastResult = result;
    // 回写结果**不算**一次新触发：同一轮 fire 里先记"待回写"、再补真实结果，
    // 数两遍会让 fireCount 虚高一倍（轮换阈值也跟着提前，2026-11-09 那条就记成了 2）。
    if (count) task.fireCount = (Number(task.fireCount) || 0) + 1;
    this.#save();
    return task;
  }

  async create({ title, prompt, when, target, createdBy } = {}) {
    const name = String(title ?? '').trim();
    if (!name) return fail('title 得写一句，`list` 与提醒里都靠它认任务');
    if (name.length > TITLE_MAX) return fail(`title 太长了（${name.length} 字），${TITLE_MAX} 字以内`);
    const body = String(prompt ?? '').trim();
    if (!body) return fail('prompt 得写清楚到点要办什么，否则那一轮只能瞎猜');
    if (body.length > PROMPT_MAX) return fail(`prompt 太长了（${body.length} 字），${PROMPT_MAX} 字以内`);
    const parsed = parseWhen(when);
    if (!parsed.ok) return parsed;
    // 数量闸用**对账后**的活动数：不先对账的话，宿主早就结束的僵尸任务会一直占着名额，
    // 排到 50 条上限之后就再也排不进新任务了（2026-11-19 修）。
    // 对账本身就失败（宿主没 catalog / 读不出来）时它内部已经吞掉，这里照旧往下走。
    await this.syncFromHost();
    if (this.#activeTasks().length >= MAX_TASKS) {
      return fail(`这个会话已经有 ${MAX_TASKS} 条活动任务了（上限）。先 remove 掉一些再排`);
    }
    const creator = String(createdBy ?? '').trim();
    const rawTarget = String(target ?? '').trim();
    const to = rawTarget ? parseTarget(rawTarget) : { ok: true, target: creator };
    if (!to.ok) return to;
    if (!to.target) return fail('没法确定到点叫醒谁：target 没写，而且当前会话也不是群或私聊');
    if (!targetAllowed(this.hub?.config, to.target)) {
      return fail(
        `target ${to.target} 不在这个插件的会话名单里（agent.groups / agent.privates）。` +
          '要么先把它加进去，要么排给一个已经在名单里的会话',
      );
    }

    let sessionId;
    try {
      sessionId = await this.ensureSession();
    } catch (err) {
      return fail(`总机会话没起来（宿主 agents 不可用？）：${err?.message ?? err}`);
    }
    const svc = this.hub?.scheduleSvcOf?.() ?? this.hub?.scheduleSvc ?? null;
    if (typeof svc?.create !== 'function') {
      return fail('宿主没有 schedule 服务，排不了定时任务（DSH 版本太老？）');
    }

    const id = `tsk_${Math.random().toString(36).slice(2, 8)}`;
    // 宿主塞给总机会话的那句（`m36360`）：**只留一个标记**。
    // 枢纽是从 `session/event` 里的 `schedule_id_json` 认出这条排期的，不靠这句话；
    // 一句话里写"处理它：调 fire"只会让总机会话真去调，然后多花一轮模型。
    const frame = '[定时提醒]';
    let record;
    try {
      // 宿主 0.2.x：`create(request, actorSessionId?, signal?)`——request 在第一参，
      // 投递目标要写在 `target` 里（`{kind:'session', sessionId}` 才是"叫醒这条会话"）
      record = await svc.create(
        { title: name, prompt: frame, timing: parsed.host.timing, target: { kind: 'session', sessionId } },
        sessionId,
      );
    } catch (err) {
      return fail(scheduleErrorText(err));
    }
    const task = {
      id,
      title: name,
      prompt: body,
      when: parsed.when,
      target: to.target,
      createdBy: creator || to.target,
      sessionId,
      scheduleId: String(record?.id ?? ''),
      nextAt: String(record?.scheduledAt ?? ''),
      active: true,
      lastAt: null,
      lastResult: '',
      fireCount: 0,
    };
    this.#tasks.push(task);
    this.#save();
    return ok({ id, title: name, wakes: to.target, every: parsed.label, nextAt: task.nextAt });
  }

  /** 删任务：本地记录与宿主排期**一起删**。宿主那边已经没有时也算成功（幂等）。 */
  async remove(id) {
    const task = this.#tasks.find((t) => t.id === String(id ?? '').trim());
    if (!task) return fail(`没有这个任务：${id}。用 list 看一眼 id`);
    let deleted = false;
    const svc = this.hub?.scheduleSvcOf?.() ?? this.hub?.scheduleSvc;
    if (task.scheduleId) {
      try {
        deleted = await deleteScheduleOf(svc, task.scheduleId, task.sessionId || this.#sessionId);
      } catch (err) {
        // 删不掉就**别删本地记录**：留着还能再删一次；删了记录却留下排期，是"删了却还在响"。
        if (String(err?.code ?? '') !== 'schedule_not_found') {
          return fail(`宿主那边删除失败：${err?.message ?? err}`);
        }
        deleted = true;
      }
    }
    this.#tasks = this.#tasks.filter((t) => t.id !== task.id);
    this.#fired.delete(task.id);
    this.#save();
    return ok({ id: task.id, title: task.title, hostDeleted: deleted, note: deleted ? '' : '宿主里本来就没有这条排期，已清掉本地记录' });
  }

  /**
   * 宿主把提醒投进了总机会话：按 `schedule_id` 找回任务并投递。
   *
   * 这条路是**枢纽自己**走的（`m36272` 用户定案），不再让中间人跑一轮模型去调 `fire`——
   * 中间人那轮既慢又会出错，而"到点什么"这件事本来就不需要模型理解。
   */
  async fireBySchedule(scheduleId, opts = {}) {
    const key = String(scheduleId ?? '').trim();
    if (!key) return fail('没有 schedule_id');
    const task = this.#tasks.find((t) => t && t.scheduleId === key);
    if (!task) return fail(`没有对应 ${key} 的任务（可能已经删了）`);
    return this.fire(task.id, opts);
  }

  /**
   * 到点响应：按记录把提醒投给目标会话并唤醒它。
   *
   * 只有总机会话能调（`caller` 校验在工具层做，那里才知道是谁在调）；这里只管"这一次算处理完了"。
   *
   * `source`：`'hub'` 表示这次是枢纽自己从会话事件里认出来的到点（`fireBySchedule`），
   * 那条路要靠"现在到底到点没有"来兜底——认错事件的代价就是把还没到点的任务投出去。
   * 手动 `run` 与总机会话调 `fire` 不带 `source`，不受这道闸限制。
   */
  async fire(id, { note = '', caller = '', source = '' } = {}) {
    const key = String(id ?? '').trim();
    const task = this.#tasks.find((t) => t.id === key);
    if (!task) return fail(`没有这个任务：${key}。用 list 看一眼 id`);
    if (caller && caller !== TASK_SESSION_KEY) {
      return fail('这是任务到点的内部动作。自己排的提醒用 create，别直接调 fire');
    }
    if (!task.active) return fail(`任务 ${key} 已经结束了`);
    // **到点闸**（2026-11-22 修）：枢纽认出来的提醒必须真的到点了才投。
    // 原来这里没有任何时间判定，只有 60 秒去重，触发源一旦认错（把 `[SCHEDULE CHANGE]`
    // 当投递）就会提前一整天把提醒砸出去。标的时刻取 `when.ts`（`at` 任务）或宿主回写的
    // `nextAt`（周期任务），提前不到 `EARLY_GATE_MS` 的照常放行。
    if (source === 'hub') {
      const due = this.#dueAtOf(task);
      if (Number.isFinite(due) && Date.now() + EARLY_GATE_MS < due) {
        return ok({
          id: key,
          early: true,
          woke: null,
          due: new Date(due).toISOString(),
          note: `还没到点（${whenLabel(task.when)}），这次触发忽略`,
        });
      }
    }
    const last = this.#fired.get(key) ?? 0;
    // 已经投过就**正常返回**（`m36272`）：枢纽接管投递之后，中间人那一轮总会晚一步调到这里。
    // 报错会让模型以为失败、然后开始"想办法"（真机上这样白等过两分半）。
    if (Date.now() - last < FIRE_DEDUPE_MS) {
      return ok({ id: key, already: true, woke: task.target, note: '这一轮已经由枢纽投递过了' });
    }
    // **先占位再干活**（`m36360`）：宿主的同一次到点会先后发两个事件
    // （`agent/inbox/spliced` 与 `user/message`），枢纽两条都会看见。占位放在 `await` 之后，
    // 两次调用就都能通过去重检查——真机上就是同一个 20 秒提醒响了两次，第二份还排队等
    // 目标空闲，晚了一分多钟才砸下去。
    this.#fired.set(key, Date.now());

    const extra = String(note ?? '').trim();
    const text = [
      `[定时提醒] ${task.title}（${whenLabel(task.when)}）`,
      `提醒内容：${task.prompt}`,
      extra ? `补充：${extra}` : '',
      '（这是你自己排的提醒，不是谁在跟你说话。要不要说话、说什么，你定；不说也完全没问题。）',
    ]
      .filter(Boolean)
      .join('\n');

    // **不许在这儿等**（`m36117`）：`reawake` 会先等目标会话当前那一回合落定再叫醒它
    // （对话中就排队），目标那边只要还在跑，这一次 `fire` 就会挂在那里——真机上挂了 140 秒，
    // 宿主把整个 tool call 判成 aborted，那一条提醒就这么丢了。
    // 提醒本来就是排进去、等它空下来再说，所以这里只负责投递，不等结果。
    let woke = null;
    let rebuilt = false;
    const wakeP = Promise.resolve()
      .then(() =>
        this.hub?.mind?.reawake?.(task.target, {
          reason: 'task',
          text,
          summary: `定时提醒：${task.title}`,
        }),
      )
      .then(
        (r) => r,
        (err) => ({ woke: false, reason: err?.message ?? String(err) }),
      );
    try {
      woke = await Promise.race([wakeP, new Promise((r) => setTimeout(() => r(null), WAKE_ASYNC_MS))]);
    } catch (err) {
      this.#fired.delete(key); // 失败不占位：允许下一轮再投
      this.#note(key, `失败：${err?.message ?? err}`);
      return fail(`叫醒 ${task.target} 失败：${err?.message ?? err}`);
    }
    if (woke === null) {
      // 8 秒内没等到结果，先如实记"待回写"，落地后再补成真实结果。补写不算新触发。
      this.#note(key, wakeResultLabel(null));
      void wakeP.then((r) => {
        this.#note(key, wakeResultLabel(r), { count: false });
        this.#save();
      });
      // 宿主那边这一刻已经把回执记账了；用它的账纠正本地（别只信自己 +1）。
      await this.syncFromHost({ force: true });
      await this.#rotateIfNeeded();
      return ok({ id: key, woke: task.target, every: whenLabel(task.when), queued: true });
    }
    if (woke?.woke === false) {
      this.#fired.delete(key);
      this.#note(key, wakeResultLabel(woke));
      return fail(`叫醒 ${task.target} 没成功：${woke.reason ?? '宿主没接住这一轮'}`);
    }
    rebuilt = Boolean(woke?.result?.unarchive);
    // 记账口径与超时分支一致：到底说没说、说了几条，一眼能看出来（别再写"已投递"）。
    this.#note(key, wakeResultLabel(woke));
    // 一次性任务响过之后宿主会把它标 `ended`，本地也要跟着结束；`fireCount` 以宿主回执条数为准
    // （2026-11-19 修：以前只 `+1`，超时那条路径会数两遍，轮换阈值跟着提前）。
    await this.syncFromHost({ force: true });
    await this.#rotateIfNeeded();
    return ok({ id: key, woke: task.target, every: whenLabel(task.when), rebuilt });
  }

  /** 立刻投一次（调试用）：不动排期，也不改任务本身。 */
  async run(id, { caller = '' } = {}) {
    const key = String(id ?? '').trim();
    this.#fired.delete(key); // 手动跑不受 60 秒去重限制
    // `run` 是"人让我现在试一下"，任何会话都能对自己的任务用；所以不传 caller（`fire` 里
    // 只有**非空** caller 才做总机校验——空串表示"这条不是定时器触发的"）。
    return this.fire(key, { caller: '', requestedBy: caller });
  }

  /**
   * 总机上下文回收：触发满 N 次就换一条新会话，把排期整体搬过去。
   *
   * 顺序是**先建后删**：新排期全部建成才删旧的，所以中间没有"两头都没有"的空档。
   * 代价是重叠的几秒里同一个任务可能被两处各触发一次——`fire` 的 60 秒去重挡住。
   * 任何一步失败就整体回滚（删掉刚建的），旧会话继续用：宁可上下文涨，也不能让任务全丢。
   */
  async #rotateIfNeeded() {
    const every = this.resetEvery;
    if (!every || this.#busy) return null;
    // 只统计属于当前总机会话的触发次数：已结束的一次性任务绑在旧 sessionId 上，
    // 轮换后不再计入新会话，避免它们（尤其是 syncFromHost 校准后）导致每次触发都死循环轮换。
    const total = this.#tasks.reduce((sum, t) => {
      const belongsHere = t.sessionId ? t.sessionId === this.#sessionId : t.active !== false;
      return belongsHere ? sum + (Number(t.fireCount) || 0) : sum;
    }, 0);
    if (total < every) return null;
    this.#busy = true;
    const svc = this.hub?.scheduleSvcOf?.() ?? this.hub?.scheduleSvc;
    const from = this.#sessionId;
    const created = [];
    try {
      const next = `onebot-hub:tasks.r${Date.now().toString(36)}`;
      this.hub?.hostRef?.pinSessionId?.(TASK_SESSION_KEY, next);
      await this.hub?.mind?.pool?.retire?.(TASK_SESSION_KEY, 'task-reset').catch?.(() => {});
      this.#sessionId = next;
      await this.hub?.mind?.ensureAgent?.(TASK_SESSION_KEY);

      for (const task of this.#tasks.filter((t) => t.active)) {
        const parsed = parseWhen(encodeWhen(task.when));
        if (!parsed.ok) continue;
        // 与 create() 保持一致：枢纽靠 schedule_id 认任务，不写让总机会话调 fire 的旧指令。
        const frame = '[定时提醒]';
        const record = await svc.create(
          { title: task.title, prompt: frame, timing: parsed.host.timing, target: { kind: 'session', sessionId: next } },
          next,
        );
        created.push({ task, oldId: task.scheduleId, newId: String(record?.id ?? ''), nextAt: String(record?.scheduledAt ?? '') });
      }
      for (const row of created) {
        row.task.scheduleId = row.newId;
        row.task.sessionId = next;
        row.task.nextAt = row.nextAt;
        row.task.fireCount = 0;
      }
      for (const row of created) {
        if (!row.oldId) continue;
        try {
          await deleteScheduleOf(svc, row.oldId, from);
        } catch {
          /* 删不掉旧排期只会多重触发一次，去重挡得住；不因此回滚已经成功的新排期 */
        }
      }
      this.#save();
      this.log(`定时任务总机会话已轮换：${from} → ${next}（搬了 ${created.length} 条）`);
      return { ok: true, from, to: next, moved: created.length };
    } catch (err) {
      for (const row of created) {
        try {
          await deleteScheduleOf(svc, row.newId, this.#sessionId);
        } catch {
          /* 回滚尽力而为 */
        }
      }
      this.#sessionId = from;
      this.hub?.hostRef?.pinSessionId?.(TASK_SESSION_KEY, from);
      this.log(`定时任务总机会话轮换失败，继续用旧会话：${err?.message ?? err}`);
      return { ok: false, error: String(err?.message ?? err) };
    } finally {
      this.#busy = false;
    }
  }
}

/** 把内部 `when` 还原成 `when:` 小语法（轮换时要按同样的节奏重新排）。 */
export function encodeWhen(when) {
  if (!when) return '';
  if (when.kind === 'at') return `at:${new Date(Number(when.ts)).toISOString()}`;
  if (when.kind === 'after') return `after:${when.seconds}`;
  if (when.kind === 'daily') return `every:daily@${when.time}`;
  if (when.kind === 'every') return `every:${when.seconds}`;
  return '';
}

/** 把宿主的 `ScheduleToolError` 翻成模型看得懂的一句话（别把 code 直接甩给它）。 */
export function scheduleErrorText(err) {
  const code = String(err?.code ?? '');
  const message = String(err?.message ?? err ?? '');
  if (code === 'frequency_too_high') return `排得太密了：${message}`;
  if (code === 'not_future') return `那个时刻已经过去了：${message}`;
  if (code === 'invalid_time_zone') return `时区不对：${message}`;
  if (code === 'invalid_prompt' || code === 'invalid_rule') return `内容或节奏不合法：${message}`;
  if (code === 'subagent_session') return '这个会话是子 agent 的，宿主不接受给它排任务';
  return `排期失败：${message}`;
}
