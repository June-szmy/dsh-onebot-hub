# dsh-onebot-hub 代码逻辑审查与修复记录（2026-12-16）

本文记录 2026-12-16 对 `dsh-onebot-hub` 核心链路及既有改动进行代码审查后完成的 10 项逻辑修复，共涉及 **8 个源码文件**。

## 一、改动总览

| # | 优先级 | 文件 | 问题简述 | 修复摘要 |
| --- | --- | --- | --- | --- |
| 1 | 高 | `lib/mind.js`<br>`lib/memory/receipt.js`<br>`lib/index.js` | 段中 `forgetStaticContext` 或 `reawake` 换预设后，`#staticGiven` 永不回写导致整段每轮重发 48k；且结算动态块 `active` 也会误触发清账 | `buildReceiptChanges` 拆出 `staticShifted`（仅统计长期/短期记忆）；`Mind` 新增 `#staticEpoch` 与 `#commitStaticGiven()`，`flush`/`reawake` 均按最新 epoch 正确回写 `#staticGiven` |
| 2 | 高 | `lib/tasks.js`<br>`lib/mind.js` | `wakeResultLabel()` 因 `describeReply(null)` 返回 `'（未回复）'` 恒判为真，所有定时任务结果恒记为「说了 1 条」 | `Mind.reawake()` 返回新增 `sentCount`；`wakeResultLabel()` 优先读取 `sentCount`，并对 `'（未回复）'` 兼容判为「静默」 |
| 3 | 高 | `lib/tasks.js` | `#rotateIfNeeded()` 汇总了已结束一次性任务的 `fireCount`（且不随轮换清零），达阈值后陷入每次必轮换死循环；重建排期仍写入旧版 `onebot_task(op:'fire')` 指令 | 仅统计绑定到当前总机 `sessionId` 的任务计数；轮换重建排期统一使用 `'[定时提醒]'` |
| 4 | 高 | `lib/mind.js` | `deliver()` 写入 `#turnSent` 时覆盖不累加，且外部代发/系统话术会污染正在进行的回合 | 排除 `external` 与 `candidate.system`，同轮多次发送时累加 `sent`/`total` |
| 5 | 高 | `lib/mind.js`<br>`lib/index.js` | `activeActorId` 全局单例导致多会话并发串台；`liveContext()` 未传 `speakers`，多人精简卡在真实回合中不生效 | `Mind` 新增按 `sessionKey` 隔离的 `#turnActors` 账本；`index.js` 不再把全局 `mind.activeActorId` 覆盖传给 `liveContext` |
| 6 | 中 | `lib/memory/assembler.js` | 人物卡精简模式传给 `filterForScope` 时漏掉 `at` 字段，导致「取最近 3 条事实」排序失效 | 映射对象补齐 `at: f.at` |
| 7 | 中 | `lib/agent/pool.js` | `#adoptLive()` 触发 LRU 淘汰时未传 `{ protect: agentKey }`，满载时可能把刚领养的会话立刻淘汰导致 `wake()` 抛错 | 改为 `this.#evictIfNeeded({ protect: agentKey })` |
| 8 | 中 | `lib/external-send.js` | 失败响应也写入 `requestId` 去重表并被重试当 HTTP 200 返回；空 `storageDir` 误放行 `./media`；Windows 大小写与盘符根目录路径校验边界缺陷 | 仅在 `out.ok` 时写入去重表；`storageDir` 非空才拼 `media`；改用 `path.relative` + Windows 大小写归一校验目录包含关系 |
| 9 | 中 | `lib/mind.js` | `CROSS_GUIDANCE` 为数组未 `.join('\n')`，拼进 prompt 时两条指导语被英文逗号黏连在同一行 | 补上 `.join('\n')`，与同文件其它 `*_GUIDANCE` 常量保持一致 |
| 10 | 中 | `lib/media.js` | `MediaStore.resolve()` 登记宿主 `attachments` 时对图片放开了 `maxBytes` 限制，与设计注释和测试预期冲突 | 将条件收紧为 `if (this.attachments && bytes.length <= this.maxBytes)` |

---

## 二、逐项改动明细

### 1. 修复静态上下文 `#staticGiven` 锁死重发与 `active` 结算误触发

* **涉及文件**：
  * `lib/memory/receipt.js`：`buildReceiptChanges()`
  * `lib/index.js`：`onebot_memory` 工具执行体（约 L5321-5329）
  * `lib/mind.js`：`#staticEpoch`、`liveContext()`、`forgetStaticContext()`、`#commitStaticGiven()`、`flush()`、`reawake()`
* **原问题**：
  1. `lib/mind.js` 原先只在 `flush()` 末尾执行 `if (openingRound && ok) this.#staticGiven.add(sessionKey)`。当段中调用 `forgetStaticContext()` 或通过 `reawake()` 换预设清掉 `#staticGiven` 后，后续轮次 `openingRound` 均为 `false`，`#staticGiven` 永远不会被重新写入，导致整段后续每一轮都以 `full` 模式重发约 48k 静态上下文。
  2. `lib/memory/receipt.js` 将动态块 `active` 的序号移动也计入 `delta.shifted`，导致结算任意非末尾活跃项都会触发 `forgetStaticContext()`。
* **改动内容**：
  * `lib/memory/receipt.js`：拆出 `staticShifted`（仅检查 `longTerm` 与 `shortTerm` 是否发生序号前移），保留原 `shifted` 字段兼容外部调用。
  * `lib/index.js`：清账条件改为 `if (result.ok && (delta.staticShifted || selfChanged))`。
  * `lib/mind.js`：
    * 新增 `#staticEpoch = new Map()`，每次 `forgetStaticContext(key)` 递增该会话版本号；`liveContext()` 缓存写入 `{ text, mode, epoch, ... }`。
    * 新增 `#commitStaticGiven(sessionKey, { ok, needStatic, epochBefore })`：若本轮未在中途清账且本轮需要发送静态块，投递成功即写入 `#staticGiven`；若本轮中途清过账，仅当宿主随后已重新拉取最新 `epoch` 的 `full` 上下文时才写入，否则留给下一轮发完最新静态块后再记账。
    * `flush()` 与 `reawake()` 都在 `#openingText()` 之后记录 `staticEpochBefore` / `needStatic`，并在 `#noteSpokeOutcome()` 之前调用 `#commitStaticGiven()`，避免与回休眠/段内轮换的清账产生时序覆盖。

---

### 2. 修复定时任务 `wakeResultLabel()` 恒记「说了 1 条」

* **涉及文件**：
  * `lib/mind.js`：`reawake()`（约 L2855-2878）
  * `lib/tasks.js`：`wakeResultLabel()`（约 L68-82）
* **原问题**：
  * `describeReply(null)` 返回非空字符串 `'（未回复）'`；默认 `replySendNow=true` 时 `candidate` 恒为 `null`，而 `wakeResultLabel()` 判断 `(r?.reply ? 1 : 0)` 恒为 `1`，导致定时任务静默或发多条时全部被记成「说了 1 条」。
* **改动内容**：
  * `lib/mind.js`：`reawake()` 计算 `const sentCount = delivered?.sentCount ?? Number(sentNow?.sent ?? 0)` 并写入返回值 `{ ..., sentCount, ... }`。
  * `lib/tasks.js`：`wakeResultLabel(r)` 优先读取 `r.sentCount`，否则按 `delivered.sentCount` → `reply.parts.length` → 非 `'（未回复）'` 文本依次兜底，准确区分「静默」与「说了 N 条」。

---

### 3. 修复定时任务总机会话轮换死循环与旧版提醒帧

* **涉及文件**：`lib/tasks.js`：`#rotateIfNeeded()`（约 L758-790）
* **原问题**：
  1. `total` 汇总了所有任务（含 `active === false` 的历史一次性任务）的 `fireCount`，轮换后只清零活动任务计数，且 `syncFromHost()` 会按宿主历史重新校准旧任务计数，导致阈值一旦达到就每次触发必轮换。
  2. 轮换重建排期时仍使用旧版 `frame`（包含 `处理它：onebot_task(op:'fire', ...)`），与 `create()` 已统一的 `'[定时提醒]'` 及 `TASK_MASTER_GUIDANCE` 冲突。
* **改动内容**：
  * `total` 仅累加绑定到当前总机会话（`t.sessionId === this.#sessionId`；兼容无 `sessionId` 老数据则仅计活动任务）的 `fireCount`，轮换切换到新 `sessionId` 后历史已结束任务自然退出统计。
  * 轮换重建排期的 `frame` 统一改为 `'[定时提醒]'`。

---

### 4. 修复 `Mind.deliver()` 的 `#turnSent` 覆盖与外部代发污染

* **涉及文件**：`lib/mind.js`：`deliver()`（约 L3050-3086）
* **原问题**：
  1. 同轮多次调用 `onebot_reply`（调用即发模式）时，`#turnSent` 的 `sent`/`total` 每次被最后一次调用覆盖，前次成功发出、后次失败时会导致回合统计误报 `sent: false, sentCount: 0`。
  2. 外部代发（`/onebot-hub/send`）和系统额度兜底消息同样走 `deliver()` 且写入 `#turnSent`，若并发撞上正在运行的回合，会污染该回合的沉默轮判定。
* **改动内容**：
  * 仅在 `!external && !candidate?.external && !candidate?.system` 时更新 `#turnSent`。
  * `#turnSent` 对 `attempts`/`sent`/`total` 做本轮累加，`deliver()` 的返回值仍保持「本次调用」自己的 `sentCount`/`total`/`failedAt`，确保单次工具回执与整轮统计各自准确。

---

### 5. 按会话隔离说话人上下文并修复多人精简卡未生效

* **涉及文件**：
  * `lib/mind.js`：`#turnActors`、`#retireAfterDormant()`、`#rotateSegment()`、`resetContext()`、`liveContext()`、`flush()`
  * `lib/index.js`：`systemPrompt.context` 注册点（约 L2865-2870）
* **原问题**：
  1. `mind.activeActorId` 为全局单例，群聊与私聊并发唤醒时会互相覆写，造成 `liveContext()` 渲染错误的人物卡及隔离上下文。
  2. `flush()` 算出的 `speakerList` 只传给了本地 `snapshot()`，真正注入模型的 `liveContext()` 未传递 `speakers`，导致 `renderPersonCards`（【这次说话的人】多人精简卡）在真实回合中不会生效。
* **改动内容**：
  * `Mind` 新增 `#turnActors = new Map()`（`sessionKey -> { actorId, speakers }`），在 `flush()` 写入，在交还/轮换/重置时按会话清理。
  * `liveContext(sessionKey, { actorId, speakers })` 优先读取本会话的 `#turnActors`，未命中时仅在 `activeSessionKey === key` 时回退全局 `activeActorId`（私聊会话可退回对端 QQ 号），并向 `snapshot()` 透传 `speakers`。
  * `lib/index.js` 将 `mind.liveContext(sessionKey, { actorId: mind.activeActorId })` 改为 `mind.liveContext(sessionKey)`，不再用全局指针覆盖会话级说话人。

---

### 6. 修复人物卡精简模式事实排序失效

* **涉及文件**：`lib/memory/assembler.js`：`renderPerson()`（约 L315-318）
* **原问题**：传给 `filterForScope()` 的 fact 映射对象漏掉 `at: f.at`，后续按 `b.at - a.at` 排序恒为 `0`，永远只截取最旧的 3 条事实。
* **改动内容**：在映射对象中补上 `at: f.at`。

---

### 7. 修复 `AgentPool.#adoptLive()` 满载自淘汰

* **涉及文件**：`lib/agent/pool.js`：`#adoptLive()`（约 L255-260）
* **原问题**：与 `ensure()` 不同，`#adoptLive()` 调用 `#evictIfNeeded()` 时漏传 `{ protect: agentKey }`；当池满且其余会话均 `busy` 时，刚领养放进表的会话会被立刻淘汰，随后 `wake()` 执行 `rec.busy = true` 抛 `TypeError`。
* **改动内容**：改为 `this.#evictIfNeeded({ protect: agentKey })`。

---

### 8. 修复外部代发 `/onebot-hub/send` 的去重与路径白名单边界

* **涉及文件**：`lib/external-send.js`：`allowedPath()`（约 L100-116）、`createExternalSendHandler()`（约 L255-260）
* **原问题**：
  1. 发送失败（`out.ok === false`，HTTP 502）仍写入 `sent` 去重表，10 分钟内同 `requestId` 重试会直接收到 HTTP 200 且无法真正重试。
  2. `hub.storage.dir` 为空时 `path.join('', 'media')` 得到相对路径 `'media'`，意外把当前工作目录下的 `media` 目录放行。
  3. `resolved.startsWith(root + path.sep)` 在 Windows 下区分大小写，且对盘符根目录（如 `C:\`）会拼出双分隔符导致误拒。
* **改动内容**：
  * 去重写入条件改为 `if (rid && out.ok)`。
  * 仅在 `hub.storage.dir` 非空时拼接默认 `media` 根目录。
  * 改用 `path.relative`（Windows 下统一转小写）判断目录包含关系：`rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))`。

---

### 9. 修复 `CROSS_GUIDANCE` 拼入 prompt 时的逗号黏连

* **涉及文件**：`lib/mind.js`：`CROSS_GUIDANCE`（约 L269-272）
* **原问题**：`CROSS_GUIDANCE` 是两元素数组而非字符串，拼入 `guidanceText` 时经隐式 `Array.prototype.toString()` 用英文逗号拼成一行。
* **改动内容**：补上 `.join('\n')`。

---

### 10. 修复 `MediaStore.resolve()` 超大图被登记进宿主附件

* **涉及文件**：`lib/media.js`：`MediaStore.resolve()`（约 L347-350）
* **原问题**：本地 blob 落盘按设计对超大图放行，但第 2 步登记宿主 `attachments` 时条件误写为 `(kind === 'image' || bytes.length <= this.maxBytes)`，导致超过 `maxBytes` 的大图仍被登记进宿主附件。
* **改动内容**：条件收紧为 `if (this.attachments && bytes.length <= this.maxBytes)`，与代码注释及测试契约一致。

---

## 三、本地验证建议

当前修改完成后，建议在本地运行以下测试套件回归验证：

```bash
npm test
```

重点关注对应模块测试：

```bash
node test/smoke-core.mjs
node test/tasks.mjs
node test/m15-e2e.mjs
node --import ./test/register-stubs.mjs test/load-check.mjs
```
