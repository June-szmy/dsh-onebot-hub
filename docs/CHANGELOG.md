# dsh-onebot-hub 更新日志（Changelog）

本仓库 fork 自 [Funny1Potato/dsh-onebot-hub](https://github.com/Funny1Potato/dsh-onebot-hub)，基于上游 `v0.12.6`（commit `b0bcc112`）独立维护，后续不再跟随上游 `0.13.x`。fork 版本号采用严格 SemVer 三段式（当前 `0.12.7`）；宿主 DSH `0.3.0-rc.3` 起内置 pnpm `11.28.5` 会校验 `package.json` 版本号，不再接受 `0.12.6.1` 这种四段写法。上游原有更新日志见 [README.md](../README.md) 的「更新日志」一节；本文只记录 fork 之后的改动（新 → 旧）。

## 当前改动文件（相对上游 v0.12.6）

| 文件 | 当前改动 |
| --- | --- |
| `lib/session-scope.js`（新增） | 用 `AsyncLocalStorage` 记本轮会话键 |
| `lib/mind.js` | 会话作用域包装、沉默轮 `pool.isBusy()` 守卫、段内轮换（轮数/token 先到先换、清状态、保持 awake）、子代理保活守卫、外部代发回流、开局快照 30 行、live 上下文静态/动态拆分与 `#staticGiven` 账本（含按会话 epoch 回写修复）、按会话隔离的说话人账本（`#turnActors`）、同轮发送累加与外部代发隔离、`sentNow` 结算修复、`CROSS_GUIDANCE` 换行拼接、token 用量累计、`resetContext`、引用号行尾与 guidance、`hub-out.refs` 带 `originSessionId` / `replyRoute`（2026-12-23） |
| `lib/index.js` | 会话归属推断、`reasoningEffort` 落请求、预设默认 default、工具遮罩白名单/通配、工具清单分层读（全局层：无 scope 的 `tools.getAll()`；当前可见：`tools.getAll(agent)`；兼容旧 `schemas()`）、生图引导每次装配现算、任务状态对接、`onebot_reply` 调用即发、外部代发路由与配置、引用 `quote_ref`/`quote_expect` 与回执回显、`onebot_memory` 回执瘦身与按 `staticShifted` 清静态账、`liveContext` 不再传全局 `activeActorId`、`onebot_memes list q` 筛选、`onebot_context` 分块统计、QQ 私聊引用回源桥装配与 `onUpstreamEvent` 分诊、`onebot_hub_status.sessionReplyBridge` |
| `lib/tasks.js` | 适配宿主 `schedule` 新签名、`wakeResultLabel` 读 `sentCount` 记账、`syncFromHost()` 对账、定时提醒到点闸、段内轮换只统计当前总机会话且重建提醒帧统一为 `[定时提醒]` |
| `lib/chat-commands.js` | `!reset` 走 `Mind.resetContext()`，真交还宿主会话 |
| `lib/reply.js` | `resolveQuoteRef()`：只认 hub 的 `t…` 引用号，核对会话/时效/原文摘录后映射上游 `message_id`；`quote_ref` / `quote_expect` schema |
| `lib/quote-ref.js`（新增） | 引用号（时间线 `t…` id）生成、12 小时时效、目标摘要；`quoteRefTag()` 行尾标签、`stripCarrierRef()` 去重 |
| `lib/client.js` | 设置页新增字段的标签/说明 |
| `lib/agent/policy.js` | `AWAKE_SILENT_TURNS=5`、轮换 `rotateTurns`/`rotateTokens` 默认值与解析、`segmentTurns`/`segmentTokens`、`outsideSince`/`outsideCapped` |
| `lib/agent/pool.js` | `hasRunningSubagents()`（查直接子代理）、`#adoptLive()` 满载时保护刚领养的会话不被淘汰 |
| `lib/stamp.js` | `mdhms`/`hms`/`fulls` 秒级时间戳 |
| `lib/external-send.js`（新增） | `POST /onebot-hub/send` 外部代发入口；失败响应不写去重表、空 `storageDir` 不拼默认 media 目录、路径包含判断改用 `path.relative`（兼容 Windows 大小写与盘符根目录）；DSH 0.3.0-rc.4 webServer 路由显式 `auth: 'anonymous'`（给无 cookie 的桌面脚本）；2026-12-23 起显式 `replyRoute:true` + 合法 `originSessionId`（只私聊）才在成功后记引用回源路由 |
| `lib/session-reply-bridge.js`（新增） | 桌面 QQ 消息 → 源会话：`session-bridge/routes.json`（7 天 TTL / 最多 2000 条）、入站私聊引用匹配（超管 + 纯文字）、`sessionController.prompt(mode:'steer')`、去重（pending→unknown 不重发）、归档预检与失败系统提示、桥统计 |
| `lib/memory/assembler.js` | `renderWindow` 秒级时间与消息行尾引用号、`staticText`/`dynamicText` 拆分（静态名单 `memory`/`self`/`memes`）、人物卡精简模式补 `at` 修复事实排序 |
| `lib/memory/digest.js` | `renderDigest` 秒级时间 |
| `lib/media.js` | `hub-media:` 引用读取返回形状修复（`bytes` → `data`）、宿主 `attachments` 登记收紧到 `maxBytes` 以内 |
| `lib/memory/receipt.js`（新增） | `onebot_memory` 回执的前后差异计算（只回本次改动）；拆出 `staticShifted`（仅长期/短期记忆序号前移）供清账使用 |

另有 **不在上表但已改动** 的文件：`lib/memes/store.js`（表情清单文案/按关键词查表的提示）、`package.json`（本地安装方式带来的字段差异）。历史补丁 `lib/hub.js`、`lib/vision.js`、`lib/media/gif.js` 已于 2026-12-01 摘除（见当日记录）。

---

## 2026-12-23

### 桌面 QQ 私聊引用回复 → 源 DSH 会话（`-ReplyRoute`，只做私聊）

- **六月拍板（12:45）**：只做私聊 `private:*`；其余按设计稿建议——脚本显式 `-ReplyRoute` 才带 `originSessionId`；成功不回执、失败才发系统提示。设计稿与交接：`default-workspace/docs/plans/DESIGN-20261223-hub-qq-session-reply.md`、`HANDOFF-20261223-hub-qq-session-reply.md`。
- **DSH 0.3.0-rc.4 探针（源码级 + 假件）**：`sessionController` 在 runtime inspect 里确认有 `resolveAgent` / `prompt` / `state`；读安装包 `dsh-api-session-controller/src/index.ts` / `commands.ts` / `agent.ts` 与 `dsh-agent/src/runtime-types.ts`：
  - `prompt(request, signal)` 请求字段为 `requestId / sessionId / mode('queue'|'steer') / content / clientTimeZone?`，返回 `{accepted:true}`；`mode:'steer'` 走 `agent.steer()`——空闲会话起一轮、运行中下一个 step 边界收到；冷会话由 `resolveAgent` 自动 resume（不是报错）。
  - 失败形状：未知 → `RemoteError('session/not-found')`；subagent → `session/agent-busy`（message 含 `owned by subagent routing`）；写句柄冲突 → `session/writer-held`。`RemoteError` 的 `.code` 是自身字段（`dsh-typert-protocol/src/remote-error.ts`）。
  - **归档与设计稿假设不同**：controller 不检查 archive，`prompt` 会 accepted，随后 `agent/pre-step` 被 `ArchivedSessionGate` 拒绝、loop 结束为 blocked（不发模型请求）。桥因此在调 `prompt` **之前**自己查 `ctx.get('workspaceRegistry').archivedSessionIds`，命中归档直接记失败并发系统提示，不让 controller 自动 resume 归档会话。其余行为按设计稿接。
- **发送侧（`C:\Users\Administrator\.dsh\profiles\desktop\scripts\desktop-qq-send.ps1`）**：
  - 新增 `-ReplyRoute` switch（UTF-8 BOM 保留）：只在该 switch 打开时读 `$env:DSH_SESSION_ID` 并写进请求体 `originSessionId` + `replyRoute:true`；默认调用字段完全不变（连 `originSessionId` 都不传）。
  - `-ReplyRoute` 下：env 为空 / 不像 `session-…` / 超 128 → 直接报错不发；`-Via onebot` 或 `-Group` 直接拒绝；找不到 hub 或 hub 返回失败 → 报错退出，不回落 3003。
- **hub 发送与记账**：
  - `lib/external-send.js`：`replyRoute === true` 时只接受 `private:*`、合法 `originSessionId`、桥可用且 superUsers 非空，否则 400/403/503 且不发；成功有上游 `message_id` 才调 `sessionReplyBridge.rememberOutbound({sessionKey,messageId,originSessionId,text})`；失败 / `dryRun` / 无 `message_id` 不记。传进 `mind.deliver` 的 candidate 加 `originSessionId` + `replyRoute:true`（session id 不进 QQ 正文）。
  - `lib/mind.js`：`hub-out` 的 `refs` 加 `originSessionId`、`replyRoute:true`（与 `message_id` 同一份 refs，`onebot_timeline` 直接可见）；发送语义不变。
- **新增 `lib/session-reply-bridge.js`**：
  - `rememberOutbound` 只收 private 会话 + 合法源 id + 非空 messageId；路由键 `sessionKey|message_id`，`text` 截 500 字（只供摘录确认）；`routes.json` 经现有 `JsonStore` 原子写（remember 防抖，pending/accepted/failed 状态边界直接写盘）。
  - `tryRouteInbound` 同步判定，只有 `event.post_type==='message'` + `private:*` + 发送者在 `chatCommands.superUsers` + `replyTargetId(event)` 命中 `(sessionKey,id)` 路由且未过期 + 纯文字 + 有入站 message_id + `sessionController` 可用才接管。正文只取 `text` 段，剥掉 `reply`/`at` 与开头的 `↩回复…` 摘要；带图片/语音/视频/合并转发/卡片/表情等任何非文字段都返回 false，照常走 `mind.observe`。
  - 命中后：入站条目先写 `refs.sessionBridge.state='pending'` + delivery `pending` 落盘 → 异步 `controller.prompt({requestId:'qq-session-bridge-'+uuid, sessionId, mode:'steer', content:[{type:'text', text: 来源头+正文}]})` → 成功写 `accepted`、失败写 `failed/error` 与 `lastError`；不自动重试。来源头 `[六月在 QQ 引用回复你 HH:MM 发的「…」]`（HH:MM 取外发 `createdAt`，原文摘录 80 字）。
  - 归档/不存在/subagent/writer-held/未知错误：不二次 prompt；失败时调 `mind.deliver(..., { system:'session-reply-bridge' })` 发一条 `[没转出去] …` 到同一私聊（不设 `external`，不进外部代发回流；QQ 系统提示里的 session id 被抹掉）；成功不发 QQ 回执。
  - 同一入站 message_id 重放：仍由桥接管（不进 `mind.observe`，避免 hub 模型重复答），但不再调 prompt；不同入站 message_id 引用同一条外发各转一次。加载时清 7 天过期路由、最多保留 2000 条；deliveries 上限 5000（同 7 天 TTL）。重启看到 `pending` → 改 `unknown` 并写回，重放不补发。
- **接线（`lib/index.js`）**：构造桥（`ctx.get('sessionController')` / `ctx.get('workspaceRegistry')?.archivedSessionIds` 惰性取，不新增 inject）；`hub.hooks.onUpstreamEvent` 先 `sessionReplyBridge.tryRouteInbound(entry, info)`，false 才 `mind.observe(entry, info)`；`hub.sessionReplyBridge` 暴露给诊断，`onebot_hub_status.sessionReplyBridge` 增加统计（routes/deliveries/hits/accepted/failed/duplicates/notices/pending/unknown/lastError/lastErrorAt）；links cleanup 里 `bridge.stop()` 后 `hub.stop()`。不启用 `tool-session-control`、不改 keepTools、不装社区 bridge、不动 DSH 本体。
- **测试**：
  - 新增 `test/session-reply-bridge.mjs`（14 组、内含多条子断言）：纯函数（origin 校验、附件过滤、来源头摘录）、外发记账/落盘、命中成功、9 类非命中、重放与不同入站、归档/不存在/subagent/writer-held/generic 失败与系统提示、重启恢复/TTL/上限、pending→unknown、`mind.deliver` refs、`external-send` 校验/成功/默认/dryRun/失败/无 message_id/去重。`node test/session-reply-bridge.mjs` → `14/14 passed`。
  - `test/load-check.mjs` 新增 2 条：apply 后桥默认沉默与状态字段；带 `sessionController` fake + 超管配置时 hook 命中直接 `prompt`、不进 `mind.observe`，非命中照旧 `observe`。load-check **100/100**。
  - `node --check`（桥 / external-send / mind / index / 两份测试）通过；`npm test` 全套退出码 **0**（log `default-workspace/tmp/hub-test-20261223-session-reply.log`）。
  - 桌面脚本用临时 fake hub（`tmp/qq-send-fake-hub.mjs` + `tmp/test-desktop-qq-send.ps1`，随机本地端口，不碰真 SnowLuma）验 A：22/22——带 `-ReplyRoute` 的 body `originSessionId === DSH_SESSION_ID` 且 `replyRoute:true`；默认调用两字段都不出现；env 空/非法、`-Via onebot`、`-Group` 都报错且零请求；找不到 hub、hub 502 都不回落 3003。
- **提交**：功能提交 `dbe880a`；文档提交 `07c1467`。
- **已验（2026-12-23 15:02，六月重启后）**：
  - `startup.log` 14:24:41 本地 `apply:done`（新 hub 已加载）；`onebot_hub_status.sessionReplyBridge` 可见。
  - 桌面源会话 `session-62a5cb0d-bd45-48ea-9726-64d39df7cb20` 用 `desktop-qq-send.ps1 -ReplyRoute` 发私聊：`routes.json` 记 `private:791625996|989987569`、`originSessionId` 对得上、`text` 是外发原文；`hub-out` 15:00:52.197 `refs.originSessionId/replyRoute:true/message_id=989987569` 对上。
  - 六月 15:02:08.663 在 QQ 引用该消息回「好的」：入站 `1347834929` 15:02:08.663 到 hub，15:02:08.694 delivery `accepted`（requestId `qq-session-bridge-aff16cb3-0e39-400d-aa8e-e821a0ba5a22`），源会话 transcript 15:02:08.693 `agent/inbox/spliced` 收到 prompt，正文 `[六月在 QQ 引用回复你 15:00 发的「老大，带 -ReplyRoute 的私聊测试来了：引用回复这条，应该会转回我现在的会话。」]\n好的`；15:02:23.773 模型完成回复。**桥入站→accepted 31ms**。
  - 延迟口径：该次源会话正在跑工具 step（15:01:14–15:02:13），`mode:'steer'` 只能到下一个 step 边界（15:02:13.06 才成为 user message，等 4.4s），其余约 10.7s 是模型生成/验证；不是桥慢。空闲会话 `steer` 直接起一轮。待办 `hub-qq-session-reply` 已验并归档。

## 2026-12-21

### 收紧引用提示词：平时不引用，只在被 @ 或内容明确相关时引用

- **背景**：12-20 晚引用修好并实机验证后，群里接话几乎每次都带引用，过于频繁。六月定：**一般情况下不用引用功能**，只在两类场景用——被某人 @ 后，引用该消息并 @ 某人回复；提及的内容明确与某条消息有关联时，引用该消息回复。
- **改法（只动提示词，解析逻辑没动）**：
  - `lib/mind.js` 的 `DEFAULT_GUIDANCE`：删掉 12-20 的两条长引用说明，压成两条——①「平时不引用」的两种场景；② 真要引用时 `quote_ref` 只抄消息行尾 `〔引用号 t…〕`、不要填 `message_id`/QQ 号/旧短号。不再把 `quote_expect` 写进每轮 guidance。引用相关两条 257 → 167 字（−90）。
  - `lib/reply.js`：缩短 `quote_ref` / `quote_expect` 参数说明（去掉与 guidance 重复的校验兜底描述）；`lib/index.js` 的 `onebot_timeline` 说明缩成「近期可引用的条目带 `quoteRef`，可填 onebot_reply 的 `quote_ref`」。
  - `test/load-check.mjs`：guidance 断言锁定「平时不引用 / 两种场景 / quote_expect 不再出现在 guidance」。
  - **mnemon 热记忆**：按六月要求删掉 12-21 那条「QQ 群接话别每条都带引用：只有别人 @ 我时再用引用，平时接话不带…」——被本轮 prompt 取代，避免重复注入。删除回执 success，entryCount 40（2026-12-20T17:15:10.801Z committed）。
- **验证**：`node --check lib/mind.js lib/reply.js lib/index.js test/load-check.mjs` 通过；`npm test` 全套退出码 0（load-check 97/97；log `default-workspace\tmp\hub-test-20261221-quote-prompt.log`）。
- **已验（2026-12-21 10:11）**：六月确认重启后没问题。抽查 09:00 之后的 8 条 `hub-out`，3 条带引用，其余 5 条普通回复未带引用。

### DSH 0.3.0-rc.4 路由默认要求登录态：外部代发入口显式声明 `auth: 'anonymous'`

- **现象**：12-21 重启后，桌面脚本 `desktop-qq-send.ps1` 发出的内容 QQ 能看到，但 hub 时间线没有记录；`-Check` 报 `3003: OK -> 知理(3845702023)`、`hub : FAIL — 试过 9851、6700、14045、3559 都没找到 /onebot-hub/send`。
- **取证**：
  - `lib/external-send.js` 还在，`lib/index.js` 仍在挂 `installExternalSendRoute`；脚本 `-Via` 默认 `hub`，payload 自带 `sessionKey` / `text` / `source` / `requestId`，不是补丁丢了或漏传参数。
  - `GET http://127.0.0.1:9851/onebot-hub/send` 返回 **401**，正文 `unauthorized`（带不带假 `x-hub-token` 都一样）；`GET /` 也是 401。安装的 DSH 0.3.0-rc.4 `dsh-host-webserver` 源码里 `authPolicy()` 是 `auth ?? 'required'`，`WebRoute.auth` 的文档也写明默认 `required`。hub 注册时没传 `auth`，请求在到 handler 之前就被宿主登录态挡了。
  - 脚本的 `Test-HubRouteAt` 把 401 当成没找到 hub；发送时 `Resolve-HubBase` 返回空，警告后回落 3003 直发。QQ 有、hub 时间线没有就是这么来的。12-21 10:12 时今日 45 条 `hub-out` 都是工具发送，`refs.external` 为 0。
- **改法**：`installExternalSendRoute` 注册路由加 `auth: 'anonymous'`。这条口子本来就是给无 cookie 的桌面脚本 / 日记链用；自己的 `externalSend.token`、会话白名单、图片目录、只读闸都照旧，宿主也仍执行 Host/Origin 检查。其它 hub 的 webServer 路由是设置页同源 fetch，仍保持默认 `required`，不放宽。
- **测试**：`test/load-check.mjs` 新增「外部代发路由：无浏览器 cookie 的桌面脚本也能到达」，断言 `registered[0].auth === 'anonymous'`；load-check 98/98，`npm test` 全套退出码 0（log `default-workspace\tmp\hub-test-20261221-external-auth.log`）。代码提交 `cd70dca`。
- **已验（2026-12-21 11:23，重启后）**：`desktop-qq-send.ps1 -Check` 出 `3003: OK -> 知理(3845702023)` 与 `hub : OK — http://127.0.0.1:1465（外部代发入口在）`。实发「外部代发修好了，这条是从 hub 走的，看看时间线里能不能查到。」→ `message_id=1689152200`、`1/1 条`；hub 时间线 11:23:09.138 出现 `id=taml75 / direction=hub-out / sessionKey=private:791625996 / decision=sent / refs.external=true / refs.message_id=1689152200`，文本对得上，今日 `refs.external` 计数 0→1。

## 2026-12-20

### 引用改成 hub 发的 quote_ref：消息行挂引用号，只按时间线 id 解析，回执回显引用对象

- **现象**：12-17 把提示词改成「填完整 message_id」之后，12-17～12-20 的 15 条带引用 hub-out 里仍有 2 条明显错：`446234858` 是毛宝的 QQ 号（时间线里没有这条 message_id），`576179185` 是老大 `/new` 那条的 message_id、却拿去引「26年36周」的提问（随后撤回重发）。更早 12-16 还有一次把老大 QQ 号 `1557232156` 当引用 id；截图里的「原消息已过期」没有定位到唯一一条，但假号/过期号都可能被客户端这样显示。
- **根因**：
  - 上下文里只有带图消息挂 `#末6位`，普通文字消息没有可用引用号；要用就得再调 `onebot_timeline` 抄十几位 `refs.message_id`。这个号与 QQ 号、群号长得一样，模型手滑抄错时旧解析器的兜底又恰好放行。
  - `resolveQuoteId` 第③条对「≥8 位、时间线查不到」的数字**原样放行**；第①条又把 `t…` 时间线 id 当合法值，与提示词「`t…` 不能当引用 id」相反；成功回执没有回显引用了谁。
- **改法**：
  - 新增 `lib/quote-ref.js`：`quoteRefOf()` 只给「时间线内部 id 是 `t…`、有上游 `message_id`、ts 在 12 小时内」的条目发引用号；`quoteRefTag()` 输出 ` 〔引用号 t…〕`；`quoteTargetView()` / `describeQuoteTarget()` 生成「谁 · 时间 · 原文前 30 字（t…）」。`stripCarrierRef()` 把出站图片占位符里旧的 `〔t…〕` 摘掉，避免同一行重复。
  - `lib/mind.js`：`formatBatchLine` 删掉 `mediaTag` 的 `#末6位`，每条可引用消息行尾统一挂引用号；`DEFAULT_GUIDANCE` 改成 `quote_ref`，并新增 `quote_expect` 原文核对说明。`lib/memory/assembler.js` 的 `renderWindow` 同一口径。
  - `lib/reply.js`：`resolveQuoteId` → `resolveQuoteRef`。只认 `t…`；`timeline.byId` 命中的条目 id 必须等于该引用号（不能再借 `byId` 认 message_id）；再核对当前会话、上游 `message_id`、12 小时时效、可选 `quote_expect` 原文包含；任一不过都不挂引用（消息照发，回执说明）。**删除短号模糊匹配与 ≥8 位原样放行**。
  - `lib/index.js`：两个 `onebot_reply` 的参数改为 `quote_ref` + `quote_expect`，两条发送路径共用 `resolveQuoteRef`；带引用的成功回执回显 `describeQuoteTarget`（会话版）/ JSON `quote`（直发版）；`onebot_timeline` 的紧凑条目新增 `quoteRef`，并在工具说明里指路。
- **测试**：`test/reply.mjs` 29 条（新增 4 条引用用例）、`test/smoke-core.mjs` 107 条、`test/load-check.mjs` 97/97、`test/m15-e2e.mjs` 236/236；`npm test` 全套退出码 0（log `default-workspace\tmp\hub-test-20261220-quote.log`）。覆盖：正确 `t…` → 真实 `message_id`、QQ 号/message_id/短号拒绝、跨会话/无 message_id/超时/`quote_expect` 不匹配拒绝、批行与窗口都挂引用号、回执回显，以及图片占位符去重。
- **已验（2026-12-20 21:42，重启后）**：21:32:46 宿主重启，`startup.log` 本地 21:32:46.602 `apply:done`。21:42:31 六月在 `private:791625996` 发「引用修了，你引用一下我这条消息」；新会话上下文里这行是 `... 〔引用号 t1kb94d〕`。模型实际调 `onebot_reply`：`{"text":"收到，引用确实挂上了","quote_ref":"t1kb94d","quote_expect":"引用修了"}`；21:42:38 发出，回执 `已发出 1/1 条（21:42:38），消息号 -1513459669。引用 → 六月(791625996) · 12-20 21:42:31：引用修了，你引用一下我这条消息（t1kb94d）`。出站 `send_msg` 的 `reply.data.id = -1713786695`，正是入站那条的 `message_id`（timeline 入站 `t1kb94d` → 出站 `t1lbel7`）；六月截图里 QQ 客户端显示了原消息引用块。**已验**。12 小时仍是保守上限，不等于客户端过期时间的承诺。

### 生图引导写死「没找到第三方生图工具」：工具清单读法 + 引导现算

- **症状**：`imageGen.engine=plugin`、配置 `enabled: true` 时，模型工具面里已有 `generate_image` / `edit_image`，系统提示 `onebot-hub:imagegen` 却写着「当前会话没找到第三方生图工具……这个会话没有生图能力」。
- **根因（两层）**：
  1. **DSH 0.3.0-rc.3 的 `ctx.tools` 没有 `schemas()`**：`ToolsService.prototype` 只有 `getAll` / `get` 等，宿主自己读可见工具用 `tools.getAll(agent)`（`dsh-tools/src/step.ts`、`dsh-cordis-host-runner/src/inspect-providers.ts`）。hub 的 `globalToolNames()` 只读 `agentCtx.tools.schemas()`，真宿主上恒为 `[]`；测试假件提供了 `schemas()`，所以测试一直绿。连带影响：`defaultToolDeny` / `pluginImageTools` / `pluginMemeTools` / `pluginTtsTools` 与 `onebot_tools` 的清单都拿不到真实工具名，工具面遮罩实际没有生效。
  2. **引导文本在 setup 时只算了一次**：`onebot-hub:imagegen` 的 `text` 是 setup 时拼好的字符串，`generate_image` 若晚于 setup 注册（宿主 `mount()` 返回后预设子插件仍可继续注册，web_search 已有先例），提示词就永久停在「没找到」分支。宿主 `PromptContext.text` 支持函数，每次装配与 `refreshContext` 都会重新求值（`liveContext` 已经这么用）。
- **改动（`lib/index.js`）**：
  - 新增 `toolAgents` WeakMap 与 `toolListOf(agentCtx)`：`tools.schemas()` 存在时走旧路，否则走 `tools.getAll(scope)`。`wrapSetup(agentKey, setup, pid)` 改为 `async (agentCtx, agent)`，在 setup 前记下宿主第二参数 Agent（`agentCtx` 的 scope 键就是它）；`globalToolNames`、`onebot_tools` 的 `capture` 与 `described` 都改读 `toolListOf`。
  - `onebot-hub:imagegen` 的 `text` 改为函数，每次装配现算 `pluginImageTools(agentCtx)`；现算抛错只记日志并返回空文本，不拖垮整次 prompt 装配。
- **验证**：
  - 读安装包的 `@deepseek-ai/dsh-tools`：`ToolsService.prototype.schemas` 为 `undefined`，`getAll` 在列；`dsh-agent-loop` 的 `setup?.(agent.ctx, agent)` 与 `createScope(loopCtx, this)` 印证 scope 键是 Agent。
  - `test/load-check.mjs` 假件改为宿主形状（去掉 `schemas()`、`getAll(scope)` 并记录 scope），假 `agents.create/resume` 给 setup 传 `handle.agent`；原 imageGen 用例改读函数文本，新增「setup 后清单先无生图工具 → 现算返回没找到；随后加入 `generate_image` / `edit_image` → 再算返回正引导」用例。
  - `node --check lib/index.js test/load-check.mjs` 通过；`node --import ./test/register-stubs.mjs test/load-check.mjs` 96/96；`npm test` 全套退出码 0。
- **生效**：**待重启 DSH 宿主**。重启后 `defaultToolDeny` 将按既有 `keepTools` / 默认遮罩真正生效（之前 `globalToolNames` 恒空 → `deny=[]`）。

### 修正：hub 的全局遮罩只认全局层（`getAll(agent)` 误遮 21 个 standard 预设工具）

- **怎么发现的**：2026-12-20 13:00 更新到 DSH 0.3.0-rc.4 并重启后复验：13:05:30 的新 hub 会话里 `onebot-hub:imagegen` 已是正引导（generate_image / generate_images / edit_image），工具表 107 → 76。但对比同群 `standard` 预设前后请求头，少的 31 个里只有 10 个是该遮的全局层工具（dbhub 4、canvas 2、decompose_image_layers、find_inspiration、reconcile_runtime、load_workspace_dependencies）；另外 21 个是 standard 预设自带的 `skill`、`write`、`edit`、`apply_patch`、`schedule_*` 4 个、`create_goal/get_goal/update_goal`、`wait_agent`、`list_agents`、`send_message`、`list_subagent_models`、`subagent_fork`、`workflow`、`ask_user_question`、`cordis_inspect`、`present`、`plugin_manager`。
- **根因**：上一条的 `globalToolNames()` 改成 `getAll(agent)`。它返回的是 agent 能看见的**全部**（global + standard 预设层 + own 的 `onebot_*`），`defaultToolDeny` 却把它当全局层来算；`tools.restrict` 对预设祖先层同样生效 → 预设工具按 keepTools 被误遮。与 hub 自己 `onebot_tools` 文案/注释的「遮罩只管全局层，预设大件遮罩管不到，只有 preset 换档能切」相反。
- **改动（`lib/index.js`）**：
  - `toolListOf(agentCtx, { scoped })` 分两路：默认无 scope 的 `tools.getAll()` = 全局层（遮罩 / `onebot_tools` 清单 / `defaultToolDeny` 用）；`{scoped:true}` 传 setup 二参的 Agent → `getAll(agent)`（只用于「这个会话现在能用什么」的第三方生图/语音/表情探测与 `onebot-hub:imagegen` 现算）。老宿主有 `schemas()` 仍走旧路。
  - 新增 `scopedToolNames()`；`pluginImageTools` / `pluginMemeTools` / `pluginTtsTools` 改用它；`globalToolNames()`、`applyToolDeny` 过滤、`onebot_tools` 的 capture / described 继续用全局层，恢复只数全局的口径。
  - 修正文案：`lib/client.js` 的 `agent.keepTools` 设置说明、`docs/config.md` 同项、`lib/index.js` 的 schema 注释与 `onebot_tools` 工具说明（不再说「默认保留……常用原生工具 / 其余全局大件默认遮掉」和「slim 只留 11 个原生工具」）；`README.md`「预设自带的原生工具」改为默认 standard 预设、slim 只挂 6 个原生工具插件（`dsh-tool-fs` 自带 write/edit/apply_patch，不是 11 个的封闭清单）。
- **测试（`test/load-check.mjs`）**：假件拆 `globalToolSchemas`（无 scope）与 `agentToolSchemas`（getAll(agent)）两层；imageGen setup 用例断言 deny 只含全局层非白名单（task_board_create、dbhub_list_sources），不含 read/write/subagent/web_search/skill/wait_agent；`onebot_tools` 用例断言全局清单不混入预设 skill/write；两个用例都先 retire 避免上一轮 rec / 旧 deny 混入。
- **验证**：`node --check`（lib/index.js、lib/client.js、test/load-check.mjs）通过；load-check **96/96**；`npm test` 全套退出码 0（log `default-workspace\tmp\hub-test-20261220-2.log`）。
- **已验（2026-12-20 14:29）**：宿主 14:26 重启加载 `548ae01` 后，14:29:15 新 `private:791625996` 会话（standard）的 `request/header.tools` = **97**（比 12:49 的 107 正好少 10 个该遮的全局层：dbhub 4、canvas 2、decompose_image_layers、find_inspiration、reconcile_runtime、load_workspace_dependencies；21 个预设工具都回来了，含 skill/write/edit/wait_agent/workflow 等）。该会话实际调用 `onebot_tools{list:true}` 回 restricted:true / allowedCount 34 / knownCount 48 / canEnable 14（全是全局层工具，不含 onebot_* 或预设工具）；imagegen 引导仍是正引导，模型最后报「97」。

## 2026-12-17

### 提示词补引用 id 规则

- 群聊引用又出现 `1970-01-01 08:00`：模型把消息行尾的 `#123456` 短标识当 `quote_message_id` 填；此前这条规则只在 `onebot_reply` 的参数说明里，不在每轮注入的提示词里。
- `lib/mind.js`：`DEFAULT_GUIDANCE` 新增一条——引用时 `quote_message_id` 填完整 `message_id`（从 `onebot_timeline` 条目的 `refs.message_id` 取）；行尾 `#短号` 只是媒体消息的短标识，`t…` 时间线 id 也不能当引用 id。
- 验证：`load-check` 新增 guidance 断言。

### 版本号 `0.12.6.1` → `0.12.7`（严格 SemVer）

- 宿主升级到 DSH `0.3.0-rc.3` 后内置 pnpm 升到 `v11.28.5`，对 `package.json` 的 SemVer 校验变严，四段式 `0.12.6.1` 不再被接受；版本号改为 `0.12.7`。
- `package-lock.json` 同步为 `0.12.7`。

## 2026-12-16

### 代码逻辑审查修复（10 项）

- 修复核心链路的 10 项逻辑问题，涉及 `lib/mind.js`、`lib/memory/receipt.js`、`lib/tasks.js`、`lib/memory/assembler.js`、`lib/agent/pool.js`、`lib/external-send.js`、`lib/media.js`、`lib/index.js` 共 8 个源码文件。
- 详见 [logic-fixes-2026-12-16.md](logic-fixes-2026-12-16.md)。

### `onebot_memory` 回执瘦身 + 写记忆不再每次重发整份 live 上下文

- **问题**：`onebot_memory` 回执把 `active.list` 与 `long_term_list` 整张表吐回（长期记忆 200+ 条、每条 80 字 ≈ 2 万字符）；且每次写成功都会清静态上下文账 `forgetStaticContext`，下一轮重发 48k 整份静态上下文。
- **改动**：
  - 新增 `lib/memory/receipt.js`：`captureReceiptState` / `buildReceiptChanges`，按 id 对比写入前后两份列表，返回 `changed`（`active` / `long_term` / 可选 `short_term`，每项 `added`/`modified`/`removed` + 最新 `index`，删除带 `wasIndex`）与 `shifted`（幸存条目的序号是否变化）。`before` 必须在 `applyMemoryOps` 之前拍（`store.modify` 原地改对象）。
  - `lib/index.js`：回执改为 `changed` + `counts`，附注「全表用只读的 `onebot_context`」；`forgetStaticContext` 从「`result.ok` 每次调用」收紧为「`shifted || self 变动`」——普通 add/modify 不再触发 48k 重发（回执已给新文本/序号），删/结算/前插使序号整体前移或改「关于我自己」时才重发。
  - `lib/mind.js`：`forgetStaticContext` 注释同步。
  - 补丁集新增 `lib/memory/receipt.js`，共 15 个文件。
- **验证**：用真实 `MemoryStore` + `ActiveStore` + `applyMemoryOps` 实跑 13 条断言全过（add/modify/delete、active add/update/settle、after=null 等）。

## 2026-12-14

### 段内轮换加回 token 上限（10 轮 / 5M，先到先换）

- `lib/agent/policy.js`：新增 `rotateTokens: 0`（0 = 关），`initialWakeState` 加 `segmentTokens`。
- `lib/mind.js`：`noteSessionEvent` 按 `assistant/message.usage` 的 input+cache+output 累加 `segmentTokens`（只在 awake 时）；`#maybeRotateSegment` 改为轮数或 token 先到先换，日志分三种原因；`#enterAwake` / `#rotateSegment` 清零 `segmentTokens`。
- `lib/index.js`：agent schema 与 `resolveConfig` 加 `rotateTokens`。`lib/client.js`：设置页补 `agent.rotateTokens` 说明。
- 运行配置：`agent.rotateTurns: 10`、`agent.rotateTokens: 5000000`。
- **验证**：默认解析 30 轮 / 0；线上配置 10 / 5,000,000；判据模拟 9 轮不换、10 轮换、3 轮 5M 换、4.99M 不换。

## 2026-12-13

### 开局快照「本段之前」窗口 40 行 → 30 行

- `lib/mind.js`：新增 `OPENING_MAX_LINES = 30`；`#openingText` 正常路径传 `maxLines: 30`；重启后走会话卡的路径同样 `.slice(-30)`。`assembler.js` 默认 40 不动（`onebot_context` 仍 40）。
- **验证**：40 条假事件实跑默认 40 行、传 30 输出 30 行。

### live 上下文小切：静态块只在段首发一次，段中只发动态块

- `lib/memory/assembler.js`：`assembleContext` 多返回 `staticText` / `dynamicText`，静态名单 `['memory','self','memes']`（排除法——只列静态名，新 section 默认动态）。
- `lib/mind.js`：新增 `STATIC_GIVEN_NOTE` 与 `#staticGiven` 账本；`liveContext` 段首发整份、段中只发动态块（`#liveCache` 带 `mode`）；新增 `forgetStaticContext()`；清账点与 `#openingPresented` 同步（交还、段内轮换、`resetContext`、换装 force）；`onebot_hub_status` 的 `liveContext` 加 `mode`/`staticGiven`。
- `lib/index.js`：`onebot_context` 输出加 `split`（staticChars/dynamicChars）；`onebot_memory` 写成功后清静态账，`onebot_memes` add 成功也清账。
- 评审要点（三人评审）：清单必须用**排除法**（白名单会漏 section）；`memes` 算静态但由入库/写入时清账；写记忆段内不可见是真回归需保留机制。
- **验证**：假数据探针断言静态块含【长期记忆】【表情包】、动态块不含；段首整份约 48k。

### 表情清单收窄到 30 条 + 清单外指针

- `lib/memes/store.js`（`renderForPrompt`，不在补丁集）：清单外有剩余时文案改为「清单外还有 N 个没列出来——先 `onebot_memes{action:"list",q:"关键词"}` 查 id 与简介（id 有效就能发，别编造 id）」，去掉「只能使用下面列出的 id」。
- `lib/index.js`：`onebot_memes` 的 `list` 加 `q` 关键词筛（匹配 id/简介/关键词/完整描述），返回 `matched`；去掉冗余 `promptText`。
- 运行配置：`memes.topK: 60 → 30`；真库 200 张 → 清单 47 行 / 3,060 字符（常用 35 + 新入库 10）。
- **验证**：真库实跑头部文案「…常用的 35 个、新入库 10 个，全库共 200 个；清单外还有 155 个…」。

### 修「每 5 轮就被归档」：`#noteSpokeOutcome` 漏了 `sentNow` 账

- `lib/mind.js` flush 结算点：`Boolean(candidate) || Boolean(external)` → 再加 `|| Boolean(sentNow)`。12-02「调用即发」后 reply 缓冲恒空，漏 `sentNow` 会让每轮都被记成沉默，满 5 轮回休眠归档。reawake 路径本来就带 `sentNow`。
- **验证**：抽样最近 12 段，11 段正好 5 轮；修复后段内轮数可超过 5。

### 修「段首整份从未给到」：`#staticGiven` 记账时点

- `lib/mind.js`：`liveContext` 不再在返回 full 时立即记账；改为 `#flush` 投递成功后 `if (openingRound && ok) this.#staticGiven.add(sessionKey)`。装配发生在投递前（预热/预装配），提前记账会让段首整份被吞，首条 `runtime-context` 只有 8.3~10.7k。
- **验证**：重启后每段首条 `runtime-context` 约 48k、含【长期记忆】。

## 2026-12-03

### hub 依赖改为 `link:` 源码目录（改动进入源码树）

- 从 `file:*.tgz`（解包成 `node_modules` 实心目录，任何 `pnpm install` 都会覆盖补丁）迁到 `link:F:/.../dsh-plugins/dsh-onebot-hub` + Junction；补丁直接写在源码目录，`pnpm install` 不再冲掉。运行时依赖装在源码目录自己的 `node_modules`，`.npmrc` 写 `legacy-peer-deps=true`，`package-lock.json` 同步。
- 验证：`pnpm install` 后源码树哈希全不变；模拟装其他插件后补丁副本 0 不一致；模块解析与 `lib/index.js` 整入口加载成功。

### 外部代发回流（`#externalOut`）

- `lib/mind.js`：新增 `noteExternalSend()` 队列（按 id 去重、每会话 20 条）+ `#renderExternalOut()`：把「我刚通过外部通路说过的话」插在开局快照之后、【新消息】之前；非段首轮渲最近 5 条、每条压一行 + 截 200 字，多出的报「更早的 N 条省略」；段首轮只核销被 `snapshot.events` 包含的条目。`#lastSendAt` 不再排除 `refs.external`。
- 诊断：`stats.externalOutFed` / `externalOutQueued`。
- **验证**：33 条断言 + 8 个变异体全过，旧回归全绿。

### `onebot_media{link:'hub-media:…'}` 崩溃修复（`lib/media.js` 纳入补丁集）

- `lib/media.js`：`#readBytes()` 的 hub-media 分支把 `readRef()` 的 `{bytes}` 转成后续期望的 `{data}` 并补防御，不动 `readRef()` 签名（图生图仍用 `.bytes`）。
- 同时覆盖 `durable:true` + `file:'hub-media:…'` 的第二入口。
- **验证**：`hub-media:` 读取（2.8MB gif 不崩、`mediaType image/gif`）、不存在 ref 返回 error 不抛；未修复版对照逐字复现报错。补丁集 13 → 14。

## 2026-12-02

### `onebot_reply` 调用即发（`agent.replySendNow`，默认 true）

- `lib/index.js`：`makeReplyTool` 收 `sendNow`，capture 后立刻 `take()` + `await deliverNow()`；回执写「已发出 N/M 条（HH:MM:SS）+ 消息号」；工具描述按模式生成。
- `lib/mind.js`：`deliver()` 加 `{immediate, external}`；修 `callUpstream` 断线抛出导致候选丢失、`retcode` 取失败那条；新增 `#turnSent` 本轮发言账（`flush`/`reawake`、`speakAssistantText` 兜底、`stats.lastTurn` 改用）。
- `lib/reply.js`：注释口径同步。

### 行内时间戳升秒 + 顺序标注

- `lib/stamp.js`：新增 `mdhms`（`MM-DD HH:MM:SS`）、`hms`、`fulls`。
- `lib/mind.js`：`#batchLines` 与批头「现在」升秒；`export formatBatchLine()`；插话头补「你上次发言 HH:MM:SS」，倒挂行挂「（早于你 HH:MM:SS 那条）」；`#lastSendAt` 忽略 failed/system（12-03 起不再排除 external）；额度兜底消息带 `refs.system`。
- 后续补充（同日 09:10）：`lib/memory/assembler.js` 的 `renderWindow`、`lib/memory/digest.js` 的 `renderDigest`、`lib/mind.js` 的卡行与图片补描行也改用 `mdhms`。补丁集 11 → 13（新增 assembler.js / digest.js）。

### 外部代发入口 `POST /onebot-hub/send`

- 新增 `lib/external-send.js`（挂宿主 webServer）：请求 `{sessionKey|group_id/user_id, text?, images?, quote_message_id?, requestId?, dryRun?}`；只读 403、目标白名单、图片目录限制、requestId 10 分钟去重；发送复用 `mind.deliver({external:true})`，时间线记 `hub-out + refs.external`。
- `lib/index.js`：`externalSend` 配置与路由挂载。`lib/client.js`：`agent.replySendNow` 与 `externalSend.*` 设置页四条说明。
- **验证**：`hub-reply-sendnow-check` 19、`hub-order-mark-check` 11（补后 13）、`hub-external-send-check` 34，旧回归全绿。

## 2026-12-01

### 段内轮换删掉 token 上限，只留 30 轮

- 上下文：11-21 落地为 30 轮 / 5M，12-01 去掉 token 一项，12-14 又加回 10 轮 / 5M。
- 当天改动：`lib/mind.js` 删 `#segmentUsage` 相关逻辑与 `#maybeRotateSegment` 的 token 判定；`lib/agent/policy.js` 删 `rotateTokens`/`segmentTokens`；`lib/index.js`、`lib/client.js` 同步；轮换专项 38 条断言全过。

### 子代理保活守卫（12-01 事故修复）

- 事故：父会话连续 5 轮沉默回休眠 → `pool.retire` → 宿主 `stopActivity` 把在另一个 agentKey 上的 continuable 子代理与其 ASR job 一起掐死。
- 修复：`lib/agent/pool.js` 新增 `hasRunningSubagents(agentKey)`（`ctx.agents.list()` 里找直接子级 + `origin:'subagent'` + `status:'running'`）；`lib/mind.js` 新增 `#holdForOutsideWork()`，在三条退休路径（连续沉默、空转超时、段内轮换）豁免，固定 40 分钟兜底 `SUBAGENT_HOLD_MAX_MS`（`outsideSince`/`outsideCapped` 进诊断）；`lib/agent/policy.js` 增加 `outsideSince`/`outsideCapped`。
- **验证**：37 条断言 + 12 个变异体全过。

### 摘除三个旧补丁

- `lib/hub.js`、`lib/vision.js`、`lib/media/gif.js` 的 GIF 自动拼图/送看字节/帧抽补丁摘除，归档至 `patches\hub-patch-20261119\retired-20261201\`；GIF 改用 `vision.mode=segment` + 手动 `scripts\gif-sprite-sheet.mjs`。补丁集由 12 → 9。

## 2026-11-22

### 定时提醒只认「到点投递」，不再把「排期变更通知」当提醒

- `lib/tasks.js`：`scheduleReminderOf()` 排除 `[SCHEDULE CHANGE]`，只认 `[SCHEDULE REMINDER]`（含 `[SCHEDULE REMINDER BATCH]` + `reminders_json`，返回多个 id）；`fire()` 新增到点闸：`source==='hub'` 时按 `when.ts` 或 `nextAt` 比 `now + EARLY_GATE_MS(60s)` 还晚 → `{early:true}` 不唤醒；手动 run / 总机会话不过闸。
- `lib/index.js`：`session/event` 监听按 `reminder.scheduleIds` 逐条 `fireBySchedule`，被闸的打日志。
- **验证**：7 条断言 + 变异体；旧回归全绿。

## 2026-11-21

### 普通会话段内轮换（初版 10 轮 / 30k 后调 30 轮 / 5M）

- `lib/mind.js`：`#noteSpokeOutcome` 每结算一轮 `segmentTurns += 1` 并统一判轮换；`#maybeRotateSegment` 到阈值排进 `pool.enqueue`（不当场 retire，防 `stopActivity` 连坐）；`#rotateSegment` 先落盘 → `retire('segment:rotate')` → 清软状态与 `#openingPresented` → 保持 `awake`（`since` 不变、`silentTurns=0`、`lastTurnAt=now`）；总机会话不轮换。
- `lib/agent/policy.js`：新增 `rotateTurns: 30`（0 = 关）与 `segmentTurns`；`lib/index.js`：schema/配置解析；`lib/client.js`：设置页说明（本补丁首次动 client.js）。token 上限在 11-21 初版有过（30 轮/5M），12-01 删、12-14 加回。
- **验证**：46 条断言 + 11 个变异体。

## 2026-11-20

### 引用回复时间回填为 0 修复

- `lib/reply.js` 新增 `resolveQuoteId()`：完整 message_id/上游真号直接命中；短号（≤7 位）在本会话时间线唯一命中才换，否则不挂引用；`0`/脏值/对不上不挂引用；8 位以上对不上时间线的原样放行。`lib/index.js` 两条发信路径接入。
- **验证**：10 条用例（真实 L1 时间线）全过。

### `!reset` 真清空上下文

- `lib/mind.js` 新增 `resetContext(sessionKey)`：清上下文缓存/批量窗口/回复缓冲/渲染账 → `pool.retire()` 交还宿主会话 → 状态回休眠；在飞回合排进 `pool.enqueue` 返回 `queued:true`。`lib/chat-commands.js` 的 reset 改 async 调它；`lib/index.js` 把 `mind` 挂到 `commandServices`。长期记忆/时间线/会话卡/配额不动。
- **验证**：11 条断言。

## 2026-11-19

### 补丁复原 + 任务定时适配 + 状态对账 + keepTools 通配

- 复原 11-18 重装冲掉的 6 处补丁；手写补回 3 处：`lib/media/gif.js` 12 帧 4×3（后 12-01 摘）、`lib/agent/policy.js` `AWAKE_SILENT_TURNS` 2→5、`lib/index.js` keepTools 通配。
- `lib/tasks.js`：`parseWhen` 输出 `{timing:{kind,...}}`；`create` 改用新签名；`deleteScheduleOf()` 走 `edit({id,action:'delete'})`（旧版回落 delete，`schedule_not_found` 当幂等）；`wakeResultLabel` 记账不重复计数。
- `lib/tasks.js` + `lib/index.js`：新增 `syncFromHost({force})` 用宿主 `catalog()` 对账（非 active→本地 inactive；宿主无→标结束；`fireCount` 校准；`list/all` 入口 3 秒节流对账；`create` 数量闸对账后计数；`fire` 返回前对账）。
- `lib/index.js`：`defaultToolDeny` 新增 `keepPattern()` 支持 `*` 通配（`mnemon_*`、`token_*` 等按真实工具名展开；`'*'` 整面放行兜底）。
- **验证**：8 个改动文件 `node --check` 全过；整包 65 个 js 全过；假宿主单测 + 真机数据离线预演（活动任务 24 → 3 对齐）。

## 2026-11-16

### 工具遮罩整面关闭哨兵 `keepTools: '*'`

- `lib/index.js`：`defaultToolDeny()` 最前加 `keepTools === '*'` → `return []`（整面不遮罩）。`agent.keepTools` 配置当时由白名单改为 `'*'`，随后（同日）改回全名白名单，哨兵逻辑保留。

## 2026-11-14

### `AWAKE_SILENT_TURNS` 2 → 5

- `lib/agent/policy.js`：连续沉默轮阈值 2 → 5（`mind.js` 注释同步）。

### GIF 拼图送 vlm 首帧 bug 修复（已摘除）

- 原版 `hub.js#shrinkImage` 拼了雪碧图却把原 GIF attachment 交给 `describeImage`，拼图被丢弃、缓存键挂在原 GIF sha256 上。补丁：`lib/hub.js` 新增 `describeMedia()` 走拼好的 PNG；`lib/vision.js` 缓存键按实际送看字节；`lib/index.js` 同步。**已于 2026-12-01 摘除**（GIF 改走 segment + 手动抽帧）。

## 2026-11-12

### GIF 看图拼图参数 16 帧 4×4 → 12 帧 4×3（已摘除）

- `lib/hub.js#shrinkImage` 调用 `maxFrames:12, height:360, cols:4`；`lib/media/gif.js` 默认值/注释同步（后随 12-01 摘除）。

### hub 会话 agent 预设默认档改为 DSH 默认预设

- `lib/index.js`：`presetFormOf()` 默认 `default`；`'__config__'` 提前返回 `'slim'`（点名 slim 在休眠期也能落地）；`onebot_tools` 的 preset 参数说明同步。

### 子代理被连坐掐断防抖（`pool.isBusy` 守卫）

- `lib/mind.js#noteSpokeOutcome`：连续沉默回休眠前加 `pool.isBusy()` 守卫（有在飞回合/排队唤醒就清零沉默轮）。

## 2026-11-11

### 聊天思考强度 `reasoningEffort` 真正落到请求

- `lib/index.js`：`agentOptionsFor` 带 `reasoningEffort`（有值才带）；`wrapSetup` 里 `agent/pre-step` 每步 `agent.model.select()`，活会话也能在下一步跟上（修 DSH 0.2.2-rc.1 的 `installModelSelection` 只收一个参数导致配置被忽略、请求回落默认 high）。

## 2026-11-10

### GIF 抽帧拼图初版（已摘除）

- `lib/media/gif.js`：新增 `uniformFrames`、`spriteSheet` 网格参数；`gifToSpriteSheet` 默认 `strategy:'uniform'`。
- `lib/hub.js`：`enrichImages` 对 GIF 无条件先 `shrinkImage` 拼图再看。**后于 11-12 调参、11-14 修 bug、12-01 整体摘除**。

## 2026-11-09

### 任务定时适配宿主新 `schedule` 签名（初版）

- `lib/tasks.js`：`parseWhen` 适配新 `timing` 两键、`create`/`edit` 签名、`wakeResultLabel` 记账等（11-19 完整落地为 `tasks.js` 补丁）。

## 2026-11-08

### 会话归属隔离（`session-scope.js` 初版）

- 新增 `lib/session-scope.js`（`AsyncLocalStorage` 记本轮会话键）；`lib/mind.js` 两处 `pool.wake` 包进 `sessionScope.run`；`lib/index.js` 的 `inferSessionKey` 用 `currentTurnSessionKey()`（解决多群并发唤醒时会话归属串台）。
