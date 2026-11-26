# 实施任务

## 审阅摘要

- 实施目标：实现 `sync-document`、`sync-merge`、`remote-sync` 三份新规格和 `local-persistence`、`data-portability` 的修订。第 1 组对应计划第 7 步（同步内核），第 2 组对应第 8 步（同步引擎），第 3 组对应第 9 步（平台适配），第 4 组对应第 10 步（同步界面），第 5 组对应第 11 步（端到端验收）。
- 依赖顺序：内核类型与比较 → 排序键 → 文档与投影 → 校验与编解码 → 合并 → 删除统计 → 收敛；共享类型、地址与状态规则 → repository 写回入口 → 内存 provider → 引擎各部分；服务端 provider 与契约测试 → 存储适配 → background 装配与调度 → manifest；页面客户端与状态 → 预览替身 → 入口与面板 → 文案与 README；验收矩阵。
- 完成定义：每项任务的验证条件满足后才勾选；每组末尾的验收任务通过后才进入下一组；没有新增依赖；`package.json` 的依赖、`pnpm-lock.yaml` 不变；仓库中没有真实的服务器地址和 key。
- 最终验证：`pnpm run test`（契约测试默认跳过）、`pnpm run compile`、`pnpm run build`；带环境变量的契约测试；`pnpm run preview:ui` 逐状态截图；真机检查；双配置文件验收矩阵；`fnm exec --using v22.22.1 openspec validate add-remote-sync --strict --no-interactive`。
- 约定：按 design.md 的模块落点、端口接口和算法实施；遇到规格没覆盖的合并情况或与规格矛盾的地方，停下回到 research，不在实现里猜；按全局约定写中文模块说明和 TSDoc；只用可擦除的 TS 语法。

## 1. 同步内核

- [x] 1.1 新增 `src/services/sync/types.ts`（`SyncContent` 等类型与 `SYNC_FORMAT`、`SYNC_FORMAT_VERSION`、`SYNC_ENC_NONE`、`MAX_DECODED_BYTES`）和 `src/services/sync/json.ts`（`jsonEqual`） — 验证：`pnpm run compile` 通过；`tests/sync-document.test.mjs` 中 `jsonEqual` 对键顺序不同的对象、值为 `undefined` 的属性与缺失属性、数组顺序不同、嵌套对象给出预期结果。
- [x] 1.2 新增 `src/services/sync/orderKey.ts`（`isValidOrderKey`、`keyBetween`、`keysBetween`） — 验证：`tests/sync-order-key.test.mjs` 覆盖 `sync-document`「排序键格式」的全部 Scenario；`keysBetween(a, b, n)` 在 n 为 1–50 时结果严格递增且都在 (a, b) 内；`a >= b` 或传入非法键时抛 `RangeError`。
- [x] 1.3 新增 `src/services/sync/document.ts`（`normalizeContent`、`toWire`、`createDocument`、`sameContent`、`sameLibraryContent`） — 验证：`tests/sync-document.test.mjs` 覆盖「同步文档信封」「同步内容与范围」「写入者信息与内容比较」的全部 Scenario；`toWire` 输出中已知字段不会被 `extra` 覆盖。
- [x] 1.4 新增 `src/services/sync/projection.ts`（`projectLibrary` 的最长递增子序列沿用键与同键右侧重排，`restoreContent`） — 验证：覆盖「投影」「排序键的沿用与生成」「相邻排序键相同时仍可插入」「还原」「未知字段随同步基线携带」的全部 Scenario；含多空间、空集合、组颜色有无、重复网址、非默认行为偏好的资料库投影后再还原完全一致；同一输入两次投影结果相同；单个集合 5000 张卡片打乱顺序后投影在 1 秒内完成。
- [x] 1.5 新增 `src/services/sync/validation.ts`（`parseRemoteDocument`、`validateContent`、`SyncContentError`） — 验证：覆盖「远端文档需要升级」「远端文档不合法」的全部 Scenario，返回 `unsupported` 或 `invalid` 及原因；带各处未知字段的文档经 `parseRemoteDocument` 再 `toWire` 后未知字段完整保留。
- [x] 1.6 新增 `src/services/sync/codec.ts`（`encodeDocument`、`decodePayload`） — 验证：覆盖「编码与解码」的全部 Scenario；截断的 gzip、非 UTF-8 内容、非 JSON 文本都返回 `invalid`；解压超限的用例在读到上限后停止。
- [x] 1.7 新增 `src/services/sync/merge.ts` 的 `mergeContent`：存在性判断、逐字段合并、位置整体合并、新增与同 ID 新增、删除与级联删除 — 验证：`tests/sync-merge.test.mjs` 覆盖 `sync-merge`「逐字段三方合并」「位置作为一个字段」「新增保留」「删除胜出」的全部 Scenario，即方案基线第 3.4 节合并表的每一行。
- [x] 1.8 在 `mergeContent` 中实现删除方位置（Q-001）与逐级复活 — 验证：覆盖「被删除容器里原有子项的位置」「复活容器」「跨空间移动」的全部 Scenario，包括「一侧合并集合、另一侧往被合并的集合新增」与「合并集合与另一侧调序和新增」。
- [x] 1.9 在 `mergeContent` 中完成偏好与未知顶层键合并、规范排序，并用 `validateContent` 兜底 — 验证：覆盖「排序确定」（用投影 + 合并模拟两台设备同位置并发插入、再在两张同键卡片之间插入）、「合并结果可以没有空间」（M 没有空间，`restoreContent` 得到空的 `spaces`，`validateLibrary` 通过）、「未知字段参与合并」「合并结果校验」的全部 Scenario。
- [x] 1.10 新增 `mergeKeepBoth`（Q-002） — 验证：覆盖「合并保留两边」的全部 Scenario；结果通过 `validateContent`。
- [x] 1.11 新增 `src/services/sync/deletionGuard.ts`（`assessDeletions`、`exceedsDeletionThreshold`、`countContent`） — 验证：阈值用例：（199，1000）不触发、（200，1000）触发、（49，60）不触发、（50，100）触发、（50，101）不触发、（60，100）触发、（20，100）不触发；删除集合连带的卡片计入；流入按 L、流出按 R 的卡片总数计算；只有空间没有集合时集合数为 0。
- [x] 1.12 新增 `tests/sync-convergence.test.mjs`：固定种子的随机双设备并发修改（新增、编辑、移动、跨空间移动、删除、合并集合、行为偏好），模拟「甲先」「乙先」两种同步顺序 — 验证：覆盖 `sync-merge`「收敛」的两个 Scenario，至少 300 组；失败时输出种子和组号便于复现。
- [x] 1.13 第 1 组验收 — 验证：对 `types.ts`、`json.ts`、`orderKey.ts`、`document.ts`、`projection.ts`、`validation.ts`、`codec.ts`、`merge.ts`、`deletionGuard.ts` 运行 `grep -nE "wxt|browser\.|chrome\.|fetch\(|indexedDB|storage\."` 没有匹配；`pnpm run test`、`pnpm run compile`、`pnpm run build` 通过；`package.json`、`pnpm-lock.yaml`、`wxt.config.ts` 没有改动；汇报测试数量和覆盖的 Scenario 清单。

## 2. 同步引擎

- [x] 2.1 新增 `src/types/sync.ts`（状态、失败、消息载荷、`tabCoveSync` 记录类型）、`src/services/sync/serverAddress.ts`（`normalizeServerOrigin`、`hostPermissionPattern`）、`src/services/sync/status.ts`（`canAutoRun`、`phaseForFailure`、`isRetryable`、`backoffDelayMs`）和 `src/services/sync/records.ts`（`parseSettingsRecord`、`parseBaselineRecord`） — 验证：`tests/sync-status.test.mjs` 覆盖 `remote-sync`「服务器地址校验」的全部 Scenario（含开发与生产差异、用户信息、默认端口规范化）；`hostPermissionPattern('http://127.0.0.1:3000')` 为 `http://127.0.0.1/*`；`canAutoRun` 与 design「状态与自动触发」表逐行一致；退避依次为 30、60、120、240、300、300 秒；无法识别的记录返回明确的「无效」结果，合法 `deviceId` 被保留。
- [x] 2.2 在 `src/services/libraryRepository.ts` 新增 `applySynced` 与可选参数 `{ onCommit }` — 验证：`tests/sync-repository.test.mjs`：revision 相同时写入并返回 `applied` 与新 revision；不同时返回 `conflict` 且没有写入；键不存在且期望 revision 为 0 时写入 revision 1；读取失败、损坏、不支持的版本时抛对应 `AppError` 且没有写入；写入失败抛 `STORAGE_WRITE_FAILED`；`mutate`、`importBackup`、`applySynced`、首次初始化分别回调 `command`、`import`、`sync`、`initialize`，回调抛错不影响写入；`local-persistence`「同步写回与页面修改并发」在 repository 层成立；原有测试全部通过。
- [x] 2.3 新增 `src/services/sync/providers/provider.ts`（`SyncProvider`、`SyncProviderError`）与 `providers/memoryProvider.ts` — 验证：memory provider 自测：版本号为 `"1"`、`"2"`…；`If-None-Match` 命中返回 `not-modified`；首次写入前 `pull` 返回 `absent`；已有数据时 `push(·, null)` 和过期版本都返回带当前版本的 `conflict`；没有数据时 `push(·, "1")` 返回 `remoteVersion: null` 的 `conflict`；可注入网络错误、「写入后丢失响应」、429（`retryAfterSeconds`）、指定状态码失败和任意原始载荷。
- [x] 2.4 新增 `src/services/sync/engine.ts` 的骨架：端口装配、记录解析、操作队列与补跑、门控、权限检查、遗留 `syncing` 状态处理 — 验证：`tests/sync-engine.test.mjs`：未连接时 provider 工厂从未被调用、配置没有被写入；第 8 步场景 1（远端 304、本机未改：只有一次带 `If-None-Match` 的 GET，没有 PUT，基线记录没有重写）；场景 6（运行中触发 3 次，只补跑 1 轮，请求从不重叠）；表中每个「不运行」状态下 `alarm` 触发发出 0 个请求、`manual` 触发会发请求；新引擎实例读到持久化的 `syncing` 时照常运行；权限缺失时进入 `needs-reauthorization` 且 0 个请求。
- [x] 2.5 实现一轮同步：拉取、投影、合并、校验、删除保护入口、编码与大小检查、条件写回、推送、一次写入基线 — 验证：覆盖 `remote-sync`「一次同步的流程」的全部 Scenario（场景 2 完整一轮、只远端变化、只本机变化）；编码后超过 `maxPayloadBytes` 和 M 校验失败时本机、云端、基线都不变；写回只经 `applySynced`；覆盖「导入备份之后的同步」的全部 Scenario（本机状态用 repository 的 `importBackup` 追加与替换产生，旧备份用例应停在等待删除确认）。
- [x] 2.6 实现写回冲突与 412 的重试（最多 3 轮） — 验证：覆盖「写回时本机被修改」「推送冲突时重新合并」的全部 Scenario（第 8 步场景 3、4）；连续 3 轮 412 后状态为 `retry-exhausted`，`failureCount` 为 1，`retryAt` 为 30 秒后。
- [x] 2.7 实现待确认推送 `pending` 与提升 — 验证：覆盖「推送幂等与中途被回收」的全部 Scenario（第 8 步场景 5）：在写回后、推送后、保存基线前分别让端口抛错并丢弃引擎实例，用同一组存储新建实例后同步，本机与云端一致、没有重复的 PUT、本机修改都在；首次关联推送的响应丢失后，下一次同步不再询问三选一。
- [x] 2.8 实现首次关联（`firstLinkPass`、`resolveFirstLink`） — 验证：覆盖「首次关联」「首次推送被抢先创建」「首次关联的三种选择」「同步基线与云端不一致」「同步基线的存储」的全部 Scenario（第 8 步场景 8）：两个方向的一边为空、本机只有自动创建的 Personal、两边都空（云端存在与否）、两边都有数据的三种选择、412 后重新判断、选择期间云端变化后再次询问、基线损坏或 `linkId` 不符、已有基线时 404；用云端覆盖含 1000 张卡片的本机时不出现删除确认。
- [x] 2.9 实现大规模删除保护与 `resolveDeletion` — 验证：覆盖「大规模删除保护」的全部 Scenario（第 8 步场景 7）：超过阈值时 0 个 PUT、本机没有写回；继续后完成；远端版本或本机 revision 变化后重新计算；暂不同步后两侧都不写入且 `alarm` 触发 0 个请求；覆盖「自动触发的适用状态」的三个 Scenario（等待删除确认时定时触发不请求；暂停后管理员回滚再手动同步回到空闲；需要升级时 `extension-updated` 触发重新检查）。
- [x] 2.10 实现失败映射、退避、`connect` 与 `disconnect` — 验证：覆盖「远端文档需要升级或不合法」「失败处理」的全部 Scenario（第 8 步场景 9，用 memory provider 注入失败）；覆盖「连接时验证 key」「设备标识」「断开」的全部 Scenario 在引擎层的部分：验证失败时调用了 `permissions.remove` 且配置未写入；断开后配置只剩 `deviceId`、基线被清除、`permissions.remove` 被调用、之后的触发不调用 provider；已连接时再次 `connect` 得到 `INVALID_INPUT`。
- [x] 2.11 双设备交替离线 — 验证：第 8 步场景 10：两台模拟设备共用一个 memory provider，交替离线编辑多轮后同步，`restoreContent` 结果与云端相同；用 1.12 的生成器跑至少 100 组多轮随机会话，全部收敛；任一设备在收敛后再同步一次，0 个 PUT。
- [x] 2.12 第 2 组验收 — 验证：对 `engine.ts`、`status.ts`、`records.ts`、`serverAddress.ts`、`providers/provider.ts`、`providers/memoryProvider.ts` 运行 1.13 的 grep 没有匹配；`pnpm run test`（原有测试全部通过）、`pnpm run compile`、`pnpm run build` 通过；`createSyncEngine`、`applySynced` 及新 export 有 TSDoc；汇报第 8 步 10 类场景各自对应的测试名。

## 3. 平台适配

- [x] 3.1 新增 `src/services/sync/providers/tabCoveServerProvider.ts`（`createTabCoveServerProvider`、`classifyFailure`，超时可通过选项覆盖以便测试） — 验证：`tests/sync-provider.test.mjs` 用注入的 `fetch` 断言 `verify`、`pull`、`push` 的方法、路径、请求头（`Authorization`、`X-TabCove-Client-Version`、`X-TabCove-Device`、条件头、`Content-Type`，没有 `Content-Encoding`）、`cache: 'no-store'`、`credentials: 'omit'`、`redirect: 'error'`；覆盖 `remote-sync`「请求约定」的两个 Scenario；按 design「失败分类」逐行断言；超时、`fetch` 抛 `TypeError` 都得到 `network`；304 缺 `ETag` 时沿用请求的标签；404 `NOT_FOUND` 得到 `request-rejected`；响应中的未知字段被忽略。
- [x] 3.2 新增 `tests/sync-provider-contract.test.mjs` — 验证：不设置 `TAB_COVE_SYNC_CONTRACT_ORIGIN` 和 `TAB_COVE_SYNC_CONTRACT_KEY` 时 `pnpm run test` 显示跳过并写明需要的变量名；对本机开发服务端（新用户的一次性 key）设置后按 design「契约测试」的顺序全部通过，覆盖 200、304、404 `LIBRARY_NOT_FOUND`、412（带与不带 `ETag`）、428、401、413；测试代码和输出里没有地址和 key 的值。
- [x] 3.3 在 `src/utils/storage/index.ts` 新增 `SYNC_KEY` 与 `syncSettingsStorage`；新增 `src/utils/storage/syncBaseline.ts`（库 `tab-cove-sync`、版本 1、仓库 `baseline`、键 `current`，事务完成后才 resolve） — 验证：`pnpm run compile` 通过；库名、仓库名、键名与 design 一致；读写与清除在 3.8 真机验证。
- [x] 3.4 在 `src/types/messaging.ts` 增加 6 条 `sync:*` 消息；新增 `src/entrypoints/background/modules/sync/index.ts`（`registerSync`）；`src/entrypoints/background/index.ts` 传入 `onCommit` 转发器 — 验证：`pnpm run compile`、`pnpm run build` 通过；所有监听器在 `defineBackground` 回调中同步注册；`sync:connect` 对不合法地址返回 `INVALID_INPUT`；新增的英文错误文案在 `messages.ts` 中有简繁译文。
- [x] 3.5 新增 `src/entrypoints/background/modules/sync/scheduler.ts`（`createSyncScheduler`） — 验证：`tests/sync-scheduler.test.mjs` 用假定时器与假 alarms：2 秒内 5 次 `command` 提交只触发 1 次 `run('local-change')`；每次提交重建 `tab-cove-sync-soon`（0.5 分钟）；`sync` 与 `initialize` 提交什么都不做；未连接时提交不建 alarm、不设定时器；成功后清除 soon 与 retry；带 `retryAt` 时以 `when` 建 retry；断开后三个 alarm 全部清除；`onStartup` 和 `onInstalled` 在已连接时重建 periodic（5 分钟）并按原因调用 `run('startup')` 或 `run('extension-updated')`。
- [x] 3.6 在 `src/entrypoints/tabCove/App.tsx` 挂载与可见时发送 `sync:run({ reason: 'workspace-visible' })` 并忽略失败 — 验证：`pnpm run compile` 通过；15 秒节流已由 2.4 的引擎测试覆盖；预览中切换标签页回到工作台时控制台没有报错。
- [x] 3.7 把 `wxt.config.ts` 的 manifest 改为按 `mode` 生成的函数 — 验证：改动前后各构建一次，对比 `.output/chrome-mv3/manifest.json`：`permissions` 只多出 `alarms`，`optional_host_permissions` 为 `["https://*/*"]`，没有 `host_permissions`；开发构建的 manifest 的 `optional_host_permissions` 另含 `http://localhost/*`、`http://127.0.0.1/*`；把差异记入第 9 步汇报。
- [x] 3.8 真机检查（未配置同步） — 验证：在 Chrome 加载生产构建，不配置同步，打开工作台新建集合、保存标签页、修改行为偏好：service worker 的网络面板没有请求，`chrome.alarms.getAll()` 为空，`chrome.storage.local.get('tabCoveSync')` 为空，控制台没有新的报错；从旧版本更新时没有权限警告（`remote-sync`「未配置同步时不联网」的两个 Scenario）。
- [x] 3.9 第 3 组验收 — 验证：`pnpm run test`（契约测试显示跳过）、`pnpm run compile`、`pnpm run build` 通过；带环境变量的契约测试全部通过；manifest 差异只有 3.7 所列各项。

## 4. 同步界面

- [x] 4.1 新增 `src/services/syncClient.ts` 与 `src/store/sync.ts`（`createSyncState`、`useSync`），在 `App.tsx` 中监听 `tabCoveSync` 变化刷新 — 验证：`tests/sync-ui-state.test.mjs`：慢响应不覆盖较新的状态；消息失败时记录错误且保留已知状态；覆盖「同步状态的保存与展示」的「多个页面同时打开」Scenario（两个 store 实例收到变化后都更新）。
- [x] 4.2 新增 `src/entrypoints/tabCove/components/backupFile.ts`（`downloadLibraryBackup`），`DataTransferDialog` 改用它 — 验证：`tests/library-backup.test.mjs` 通过；预览中「下载备份」下载的文件能被同一解析器读取，内容与改动前一致。
- [x] 4.3 在 `tests/preview/runtime.ts` 实现同步替身（6 条 `sync:*` 消息、`browser.permissions` 存根、`?sync=<状态>` 与 `?permission=deny`） — 验证：`pnpm run preview:ui` 下 design「预览替身」列出的每个 `?sync` 取值都能加载，控制台没有报错；替身中只有 `203.0.113.10` 这类文档地址和明显的假 key。
- [x] 4.4 在 `App.tsx` 页脚加「同步」入口与状态点，`local-status` 按状态显示摘要 — 验证：预览中覆盖「同步入口与页脚状态」的两个 Scenario：展开与折叠侧栏都能用鼠标和键盘打开面板，Esc 关闭后焦点回到入口；空闲、同步中、需要处理三种页脚文字正确。
- [x] 4.5 新增 `SyncDialog.tsx` 的未连接与连接中状态 — 验证：预览中覆盖「一期只提供 Tab Cove 服务端」「服务器地址校验」（界面提示部分）、「access key 的处理」（格式提示不阻止连接）、「在页面里由用户点击申请权限」（`permissions.request` 是点击处理函数里的第一个 `await`；`?permission=deny` 时没有发出 `sync:connect`，面板说明需要授权）、「同步范围与隐私说明」的全部 Scenario。
- [x] 4.6 实现同步中、空闲、立即同步、断开确认，以及已连接时地址与 key 只读 — 验证：预览中覆盖「断开」（确认框说明云端数据保留、本机不变）与「更换地址或 key」的 Scenario；「立即同步」在同步中时不可重复点击。
- [x] 4.7 实现首次关联三选一（默认合并保留两边，覆盖类二次确认并提供「下载备份」）、删除确认与已暂停 — 验证：预览中覆盖「首次关联的三种选择」与「大规模删除保护」的界面部分：数量显示正确、覆盖类不经确认不会发出 `sync:resolveFirstLink`、确认框内「下载备份」可用、「暂不同步」后显示恢复办法。
- [x] 4.8 实现需要升级、需要重新授权（「重新授权」点击时先 `permissions.request`）、凭据无效、账号已停用和各类错误状态 — 验证：预览中覆盖「面板各状态与下一步」的两个 Scenario 和「权限检查与重新授权」的界面部分；错误状态显示 `code`、请求 ID 和预计重试时间。
- [x] 4.9 `DataTransferDialog` 在已连接时于导入预览增加一行说明 — 验证：预览中覆盖 `data-portability`「已连接同步时导入」的 Scenario：`?sync=idle` 时显示，`?sync=disconnected` 时不显示。
- [x] 4.10 补齐同步相关的全部三语文案 — 验证：`tests/i18n.test.mjs` 通过；在预览中切换到简体和繁體，逐个状态检查没有英文残留（地址、显示名、错误码、请求 ID 除外），覆盖「三语文案」的 Scenario。
- [x] 4.11 更新 `README.md`：删去「无云同步」「联网同步不在首版范围」「无账号、云端备份或自动同步」等描述，新增「同步」一节（怎么连接、同步什么与不同步什么、何时同步、断开的后果、权限说明含 `alarms` 与按主机申请的访问权限、按 A01 的隐私说明与删除申请方式） — 验证：`grep -n "无云同步\|联网同步" README.md` 没有过期描述；README 中的地址和 key 只用占位符；`openspec/specs` 的规范文字在归档时由本变更的 delta 更新（第 12 步）。
- [x] 4.12 真机走通一轮 — 验证：服务端用本机开发环境（或线上环境）与一次性测试 key，在 Chrome 中依次完成：连接（权限弹窗只列出所填主机）→ 首次推送 → 修改后自动同步，服务端 `library:history` 出现新版本 → 已连接时下载备份，文件中搜不到地址、key 和 deviceId（`data-portability`「备份不含同步配置」）→ 断开后 `chrome.permissions.getAll()` 不再含该主机、没有同步请求。
- [x] 4.13 第 4 组验收 — 验证：`pnpm run test`、`pnpm run compile`、`pnpm run build` 通过；预览截图覆盖未连接、连接中、首次关联选择、同步中、成功、删除确认、已暂停、需要升级、需要重新授权、凭据无效、账号已停用、断网、服务端错误、请求过于频繁、资料库过大、远端文档不合法，以及工作台无空间的空状态（`sync-merge`「合并结果可以没有空间」的界面部分）；侧栏折叠时入口可用，键盘能完成全部操作。

## 5. 端到端验证

- [x] 5.1 新增 `scripts/compare-backups.mjs`：输入两份备份 JSON，比较空间、集合、卡片（ID、名称、标题、网址、组颜色、顺序）与行为偏好，忽略 `revision`、`exportedAt` 和界面偏好 — 验证：两份内容相同的备份退出码为 0；改动一张卡片标题或顺序后退出码为 1 并输出差异的实体路径；脚本不在 `src/` 下，构建产物中没有它。
- [x] 5.2 在 `openspec/changes/add-remote-sync/validation.md` 写出双配置文件验收矩阵：每项写明 A、B 两个配置文件里各做什么、预期结果和核对方式（比较脚本、服务端 `library:history`、面板状态） — 验证：矩阵至少包含首次关联的三种情况；不同实体的并发修改；同字段冲突；删除与编辑；删除容器与新增；一侧合并集合、另一侧往原集合新增；双方重排与同位置插入；跨空间移动；双方离线修改后恢复联网；同步过程中在 `chrome://serviceworker-internals` 停掉 service worker；超过删除阈值的继续与暂不同步；导入备份（追加与替换）后的同步；吊销 key（401）；服务端暂停后恢复（期间本机编辑照常，`local-persistence`「已连接同步但服务器不可达」）；扩展重新加载后配置还在；断开后重新连接；每项标出对应的规格 Scenario。
- [ ] 5.3 用线上服务端按矩阵逐项执行（需要浏览器操作的一次给出一组步骤，由用户执行后反馈；比较脚本与 `library:history` 的输出由实施者判断） — 验证：每项都有结果；每项结束后 A、B 两份备份经比较脚本一致；service worker 中途停止、412、离线恢复三类场景没有重复或丢失。
- [ ] 5.4 修复执行中发现的问题 — 验证：每个问题先有能复现它的自动化测试，修复后该测试与受影响的矩阵项重新通过；问题出在规格本身时停下回到 research，由用户决定后再改。
- [ ] 5.5 第 5 组验收 — 验证：`validation.md` 覆盖矩阵全部项目，没执行的项写明原因；`pnpm run test`、`pnpm run compile`、`pnpm run build` 通过；`fnm exec --using v22.22.1 openspec validate add-remote-sync --strict --no-interactive` 通过；提醒用户吊销验收用户的 key。
