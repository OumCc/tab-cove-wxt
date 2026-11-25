# 远程同步插件端技术设计

## 审阅摘要

- 采用方案与原因：在 `src/services/sync/` 新建纯函数内核（文档、投影、排序键、合并、校验、编解码）和只依赖端口的同步引擎，平台适配（服务端 provider、`tabCoveSync`、IndexedDB、alarms、权限）放在 `utils/storage` 和 background 同步模块；repository 只新增一个按 revision 条件写的入口和一个提交回调。这样内核和引擎都能在 `node --test` 下用内存替身验证，Chrome 与网络只出现在最薄的一层。
- 涉及边界：资料库写入边界（新增写回入口，原有接口语义不变）、`ProtocolMap`（新增 6 条 `sync:*` 消息）、`storage.local` 新键 `tabCoveSync`、新 IndexedDB 库 `tab-cove-sync`、manifest 权限、侧栏页脚与新面板、预览替身。
- 关键兼容约束：本地模型 v1、`tabCoveLibrary`、备份格式 v1 不变；同步文档 v1 按 ADR 0003 只做兼容变化；排序键方案由本仓库实现并用测试锁定；不新增依赖；协议只按服务端「协议速查」实现。
- 验证方式：内核、引擎、provider（注入 `fetch`）、调度器（注入定时器与 alarms）用 `node --test`；provider 对本机服务端的契约测试默认跳过，显式提供地址和一次性 key 时运行；界面用 `tests/preview` 截图；IndexedDB、权限弹窗、service worker 回收、无请求检查在真机手工验证；第 5 组用双配置文件验收矩阵。
- 主要风险：Chrome 在 fetch 30 秒拿不到响应时可能回收 service worker（请求超时设为 25 秒，靠幂等收敛）；合并实现出错会悄悄丢数据（全部规则有 Scenario 测试、随机收敛测试，写入前校验 M）；同一把 key 的多台设备共享每分钟 60 次额度（遵守 `retry-after`）。
- 篇幅说明：本文要把提示词第 3 点列出的全部实现选择定死，并给第 7–10 步当实施地图，所以比一般设计长。

## 背景与约束

- [USER] 决策 A01–A16、B01–B13、ADR 0001–0003、research Q-001 至 Q-020 已定，本文只决定实现方式。
- [API] 协议以 `../tab-cove-server/openspec/changes/add-sync-api/design.md`「协议速查」和 `specs/sync-api/spec.md` 为准；本文的请求映射只是对它的引用和落地。
- [CODE] 测试在 Node 24.12 下直接导入 `.ts`（类型剥离），新代码只能用可擦除的 TS 语法：不用 `enum`、`namespace`、参数属性。
- [CODE] background 的监听器必须在 `defineBackground` 回调里同步注册（`src/entrypoints/background/index.ts`），新增的 `alarms.onAlarm`、`runtime.onStartup`、`runtime.onInstalled` 同样如此。
- [USER] 全局约定：中文模块说明；跨模块 export 写 TSDoc；不新增依赖；不切换包管理器。

## 目标与非目标

**目标**：实现 `sync-document`、`sync-merge`、`remote-sync` 三份新规格和 `local-persistence`、`data-portability` 的修订；给第 7–11 步一份不需要再做决定的实施地图。

**非目标**：服务端改动；其他同步方式；加密；部分同步；增量传输；Playwright 等自动化浏览器测试（需要新增依赖，第 11 步默认手工）。

## 当前与目标流程

**当前**：[CODE] 页面 → `@webext-core/messaging` → background `createLibraryRepository`（串行队列）→ `storage.local.tabCoveLibrary` → 各页面 `storage.onChanged` 刷新。

**目标**：

```text
页面（工作台）
  ├─ 原有命令 ──消息──▶ background repository ──写入──▶ tabCoveLibrary ──onChanged──▶ 所有页面刷新
  ├─ 同步面板 ──sync:* 消息──▶ background 同步模块
  └─ 点击「连接」「重新授权」时调用 permissions.request（只在页面）

background 同步模块
  repository.onCommit(command/import) ─▶ 调度器（3 秒防抖 + 30 秒兜底 alarm）─┐
  alarms（5 分钟 / 兜底 / 退避）、onStartup、onInstalled、页面可见 ──────────┤
                                                                         ▼
  SyncEngine（单飞）── 读本机（repository.get readOnly）
       │             ── 读写同步基线（IndexedDB tab-cove-sync/baseline）
       │             ── 读写配置与状态（storage.local tabCoveSync）
       │             ── 投影 / 合并 / 校验 / 编解码（纯函数内核）
       │             ── 写回本机（repository.applySynced，revision 条件）
       └──────────── SyncProvider（Tab Cove 服务端，fetch）──HTTPS──▶ /v1/me、/v1/library
```

## 模块与文件落点

| 路径 | 职责 | tasks 组 |
| --- | --- | --- |
| `src/services/sync/types.ts` | 同步内容、文档、未知字段、解析结果等内核类型与常量 | 1 |
| `src/services/sync/json.ts` | `jsonEqual`：与键顺序无关的 JSON 值比较 | 1 |
| `src/services/sync/orderKey.ts` | 排序键生成与校验 | 1 |
| `src/services/sync/projection.ts` | `projectLibrary`、`restoreContent` | 1 |
| `src/services/sync/document.ts` | 线上格式转换（`toWire`）、规范排序（`normalizeContent`）、`sameContent`、`sameLibraryContent`、`createDocument` | 1 |
| `src/services/sync/codec.ts` | `encodeDocument`、`decodePayload`（gzip、64 MiB 上限） | 1 |
| `src/services/sync/validation.ts` | `parseRemoteDocument`、`validateContent` | 1 |
| `src/services/sync/merge.ts` | `mergeContent`、`mergeKeepBoth` | 1 |
| `src/services/sync/deletionGuard.ts` | `assessDeletions`、`exceedsDeletionThreshold`、`countContent` | 1 |
| `src/types/sync.ts` | 跨上下文类型：状态视图、失败、消息载荷、`tabCoveSync` 记录（引擎与页面共用） | 2 |
| `src/services/sync/serverAddress.ts` | `normalizeServerOrigin`、`hostPermissionPattern`（纯函数，引擎与页面共用） | 2 |
| `src/services/sync/status.ts` | 状态与失败的纯规则：可否自动运行、失败对应的状态、退避间隔 | 2 |
| `src/services/sync/records.ts` | `parseSettingsRecord`、`parseBaselineRecord`：校验 `tabCoveSync` 与基线记录的结构 | 2 |
| `src/services/sync/engine.ts` | `createSyncEngine`：编排、单飞、重试、幂等、首次关联、删除保护 | 2 |
| `src/services/sync/providers/provider.ts` | `SyncProvider` 接口、`SyncProviderError` | 2 |
| `src/services/sync/providers/memoryProvider.ts` | 内存版 provider（引擎测试与预览替身），可注入故障 | 2 |
| `src/services/libraryRepository.ts` | 新增 `applySynced` 与可选的 `onCommit` | 2 |
| `src/services/sync/providers/tabCoveServerProvider.ts` | `createTabCoveServerProvider`（注入 `fetch`）与 `classifyFailure` | 3 |
| `src/types/messaging.ts` | `ProtocolMap` 新增 6 条 `sync:*` 消息 | 3 |
| `src/utils/storage/index.ts` | 新增 `SYNC_KEY = 'tabCoveSync'` 与 `syncSettingsStorage` | 3 |
| `src/utils/storage/syncBaseline.ts` | IndexedDB 基线存储适配 | 3 |
| `src/entrypoints/background/modules/sync/scheduler.ts` | `createSyncScheduler`：防抖、alarms、启动与更新 | 3 |
| `src/entrypoints/background/modules/sync/index.ts` | `registerSync`：装配 Chrome 端口、注册消息与事件 | 3 |
| `src/entrypoints/background/index.ts` | repository 传入 `onCommit`，调用 `registerSync` | 3 |
| `wxt.config.ts` | manifest 改为按 `mode` 生成的函数 | 3 |
| `src/entrypoints/tabCove/App.tsx` | 页面可见时发 `sync:run`（第 3 组）；同步入口、页脚摘要、面板挂载（第 4 组） | 3、4 |
| `src/services/syncClient.ts` | 页面端同步消息客户端 | 4 |
| `src/store/sync.ts` | `createSyncState` 与 `useSync`：页面同步状态 | 4 |
| `src/entrypoints/tabCove/components/SyncDialog.tsx` | 同步面板 | 4 |
| `src/entrypoints/tabCove/components/backupFile.ts` | 从 `DataTransferDialog` 抽出的 `downloadLibraryBackup` | 4 |
| `src/entrypoints/tabCove/components/DataTransferDialog.tsx` | 改用 `downloadLibraryBackup`；已连接时导入预览加一行说明 | 4 |
| `src/i18n/messages.ts` | 同步文案的简繁译文 | 4 |
| `tests/preview/runtime.ts` | `sync:*` 消息与 `permissions` 替身，`?sync=<状态>` 切换 | 4 |
| `README.md` | 同步一节与过期描述 | 4 |
| `scripts/compare-backups.mjs` | 比较两份备份的资料内容（不打进扩展） | 5 |
| `openspec/changes/add-remote-sync/validation.md` | 双配置文件验收矩阵与结果 | 5 |

内核文件（第 1 组）MUST NOT 引用 `wxt`、`browser`、`chrome`、`fetch`、`indexedDB` 或任何 storage；可以引用 `src/types/core.ts` 和 `src/services/libraryModel.ts` 的 `validUrl`、`GROUP_COLORS`、`validateLibrary`（这两个模块本身也是纯的）。引擎与 `memoryProvider` 同样不引用这些平台 API。

## 修改地图

| 区域 | 路径与符号 | 当前职责 | 计划变更 | 证据或决策 |
| --- | --- | --- | --- | --- |
| 写入边界 | `libraryRepository.ts` `createLibraryRepository` | 串行队列，`get`、`mutate`、`importBackup` | 新增第 4 个可选参数 `{ onCommit }`；新增 `applySynced`；三者共用 `serial` 与 `write` | P1 3.8；Q-007 |
| 后台装配 | `background/index.ts:16` | 创建 repository，注册 7 条消息 | 传入 `onCommit` 转发器，调用 `registerSync(repo)` | Q-007 |
| 消息协议 | `types/messaging.ts` `ProtocolMap` | 7 条消息 | 新增 `sync:getStatus`、`sync:connect`、`sync:run`、`sync:resolveFirstLink`、`sync:resolveDeletion`、`sync:disconnect` | P1 3.8；Q-011 |
| 存储键 | `utils/storage/index.ts` | `LIBRARY_KEY` | 新增 `SYNC_KEY` 与读写适配 | B02、B03 |
| 页面刷新 | `App.tsx:51-57` | 监听 `tabCoveLibrary` 与可见性 | 同一 effect 内另外监听 `tabCoveSync` 刷新同步状态；可见时发 `sync:run` | B01 |
| 侧栏页脚 | `App.tsx:208-216` | 数据管理按钮、「Saved on this device」 | 「同步」按钮放在数据管理之后；`local-status` 在已连接时显示同步摘要 | P1 3.8 |
| 数据管理 | `DataTransferDialog.tsx:37`、`:77`、`:166` | 下载函数与导入预览 | 下载逻辑抽到 `backupFile.ts`；已连接时预览加一行说明 | Q-004 |
| manifest | `wxt.config.ts` | 静态对象 | 函数形式，加 `alarms` 与 `optional_host_permissions` | A09；C3 |
| 预览 | `tests/preview/runtime.ts` | 替代 `wxt/browser` 与消息 | 新增同步替身 | 第 10 步 |

## 同步内核

### 数据类型

```ts
// src/services/sync/types.ts（摘要；字段名即线上 JSON 字段名）
export type Extra = Record<string, unknown>;            // 未知字段，值为任意 JSON
export interface SyncSpace { id: string; name: string; order: string; extra: Extra }
export interface SyncCollection { id: string; spaceId: string; name: string; groupColor?: GroupColor; order: string; extra: Extra }
export interface SyncTab { id: string; collectionId: string; title: string; url: string; order: string; extra: Extra }
export interface SyncPreferences extends Preferences { extra: Extra }
/** 参与比较、合并、保存为基线的全部内容；不含 writtenBy。数组按规范顺序排列。 */
export interface SyncContent {
  spaces: SyncSpace[]; collections: SyncCollection[]; tabs: SyncTab[];
  preferences: SyncPreferences;
  dataExtra: Extra;       // data 下的未知顶层键
  envelopeExtra: Extra;   // 信封未知字段
}
export interface WrittenBy { deviceId: string; at: string }
export interface SyncDocument { content: SyncContent; writtenBy: WrittenBy }
export type RemoteParseResult =
  | { kind: 'ok'; document: SyncDocument }
  | { kind: 'unsupported'; reason: 'format-version' | 'encryption' }
  | { kind: 'invalid'; reason: string };                // reason 为测试与调试用的英文短语，不进界面
export const SYNC_FORMAT = 'tab-cove-sync', SYNC_FORMAT_VERSION = 1, SYNC_ENC_NONE = 'none';
export const MAX_DECODED_BYTES = 64 * 1024 * 1024;
```

- 已知字段集合：信封 `format`、`formatVersion`、`enc`、`data`、`writtenBy`；`data` 的 `spaces`、`collections`、`tabs`、`preferences`；空间 `id`、`name`、`order`；集合 `id`、`spaceId`、`name`、`groupColor`、`order`；卡片 `id`、`collectionId`、`title`、`url`、`order`；行为偏好 `saveDisposition`、`restoreMode`。其余键进入对应的 `extra`，`extra` 永远不含已知键。
- `normalizeContent`：空间按（`order`，`id`）排序；集合按所属空间在空间数组中的位置、再按（`order`，`id`）排序；卡片按所属集合在集合数组中的位置、再按（`order`，`id`）排序。所有字符串比较都用 `<`（UTF-16 码元顺序）。投影、合并、解析的输出都经过它，序列化结果因此确定。
- `toWire(document)`：每层先展开 `extra` 再写已知字段，保证已知字段不会被覆盖；`groupColor` 缺省时不写；`writtenBy` 只写 `deviceId`、`at`。
- `createDocument(content, deviceId, nowMs)`：生成 `writtenBy = { deviceId, at: new Date(nowMs).toISOString() }`。

### 内容比较

- `jsonEqual(a, b)`：结构比较，对象忽略键顺序，值为 `undefined` 的属性等同于不存在；数组按位置比较。
- `sameContent(a, b)`：三类实体分别按 `id` 建索引，ID 集合必须相同且对应实体 `jsonEqual`（含 `extra`）；`preferences`、`dataExtra`、`envelopeExtra` 用 `jsonEqual`。不看数组顺序和 `writtenBy`。
- `sameLibraryContent(restored, library)`：`jsonEqual({ spaces, preferences }, { spaces: library.spaces, preferences: library.preferences })`，用于判断 M 是否需要写回本机。

### 排序键

**选择**：自行实现，不引入 `fractional-indexing` 依赖。理由：ADR 0003 把「改变排序键的生成方案」列为不兼容变化，排序键的生成与校验规则必须由本仓库锁定，不能随第三方库升级而改变；实现约 150 行；参考算法是公共领域（CC0），可以按它逐条实现。

**格式**（与 fractional-indexing 3.x 参考实现一致）：

- 数字表 `0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`（base62，ASCII 顺序即数值顺序）。
- 键 = 整数部分 + 小数部分。整数部分的首字符决定长度：`a`–`z` 表示非负整数，长度为 `首字符 - 'a' + 2`；`A`–`Z` 表示负整数，长度为 `'Z' - 首字符 + 2`。`A` 后接 26 个 `0` 的最小整数保留不用。小数部分可为空，非空时不能以 `0` 结尾。
- `isValidOrderKey(key)`：非空字符串，只含数字表字符，整数部分长度与首字符相符，不是保留的最小整数，小数部分不以 `0` 结尾。
- `keyBetween(a, b)`：`a`、`b` 可为 `null`（表示开区间端点），要求都有效且 `a < b`，否则抛 `RangeError`。参考输出：`(null,null)→a0`，`(a0,null)→a1`，`(a0,a1)→a0V`，`(null,a0)→Zz`。
- Q-019 规定当左界为 `null`、右界为 `A` 后接 25 个 `0` 和一个 `1` 时，系统返回保留整数附加小数部分 `V`，保持严格小于右界。参考实现对该右界减一会得到无效的保留值。其他有效输入保持参考算法的有效输出。
- `keysBetween(a, b, n)`：按参考实现的 `generateNKeysBetween`（一端为空时连续生成，两端都有时取中点后递归二分），返回严格递增的 `n` 个键。

### 投影

`projectLibrary(library: LibraryDocument, base: SyncContent | null): SyncContent`，对每个兄弟列表（全部空间；每个空间的集合；每个集合的卡片）执行：

1. 取同步基线中同一父级的同类子项，按（`order`，`id`）排序，得到 `id → 名次`。
2. 按本机顺序取出在基线同一父级中存在的子项的名次序列。ID 唯一，所以最长公共子序列等于该序列的最长递增子序列；用 O(n log n) 的耐心排序法求出，前驱数组回溯，结果确定。
3. 子序列中的项沿用基线排序键，称为锚点。相邻两个锚点之间（或列表首尾）连续的非锚点项组成一段，用 `keysBetween(左锚点键或 null, 右锚点键或 null, 段长)` 依次赋键。
4. 若左右锚点的键相等（并发插入留下的同键），把右锚点降为非锚点并入这一段，右界改为下一个锚点，重复直到右界严格大于左界或为 `null`。因此插入点右侧连续同键的锚点随新项一起重新赋键，其余锚点沿用原键（Q-020）。
5. 每个实体的 `extra` 取基线中同一 `id`、同一类别实体的 `extra`（不论父级），基线中没有则为 `{}`；`preferences.extra`、`dataExtra`、`envelopeExtra` 取自基线，没有基线时为 `{}`。

同一 `library` 与 `base` 两次投影结果完全相同。

### 还原

`restoreContent(content): Pick<LibraryDocument, 'spaces' | 'preferences'>`：按 `normalizeContent` 的顺序组装嵌套数组，丢弃全部 `extra`；`groupColor` 缺省时不设属性。写回时由 repository 补上 `schemaVersion` 与新的 `revision` 并调用 `validateLibrary`。

### 编解码

- `encodeDocument(document)`：`JSON.stringify(toWire(document))` → `new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))` → `new Response(stream).arrayBuffer()` → `Uint8Array`。
- `decodePayload(bytes)`：`new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))`，逐块读取并累计长度，超过 `MAX_DECODED_BYTES` 时取消读取并返回 `invalid`；拼接后用 `new TextDecoder('utf-8', { fatal: true })` 解码、`JSON.parse` 解析，再交给 `parseRemoteDocument`。任何一步抛错都返回 `invalid`。
- `CompressionStream`、`DecompressionStream`、`Blob`、`Response` 在 Chrome service worker 与 Node 24 中都是全局对象，codec 不需要端口。
- 比较 M、L、R 一律用解码后的 `SyncContent`（`sameContent`），从不比较字节。

### 远端文档校验

`parseRemoteDocument(value)` 按 `sync-document` 的顺序检查：对象 → `format` → `formatVersion`（非整数或 < 1 为 `invalid`，> 1 为 `unsupported/format-version`）→ `enc`（缺失或非字符串为 `invalid`，非 `"none"` 为 `unsupported/encryption`）→ `writtenBy` → `data` 结构与实体字段（复用 `validUrl`、`GROUP_COLORS`、`isValidOrderKey`）→ ID 全局唯一 → 父级引用存在。通过后拆出 `extra` 并 `normalizeContent`。`validateContent(content)` 对 M 做同样的字段、唯一性与引用检查，再用 `validateLibrary({ schemaVersion: 1, revision: 0, ...restoreContent(content) })` 兜底，失败抛 `SyncContentError`。

### 三方合并

`mergeContent(base, local, remote): SyncContent`，步骤顺序固定：

1. **建索引**：B、L、R 三类实体分别按 `id` 建索引。
2. **存在性**：对 L ∪ R 中每个 `id`：
   - B、L、R 都有：逐字段合并（第 3 步）；
   - B 没有、L 和 R 都有：以「不存在」为 B 值逐字段合并；
   - B 没有、只在一侧：原样保留；
   - B 有、只在一侧：缺失的一侧删除了它，实体暂不进入 M；若是空间或集合，记录「被 X 删除、Y 的版本」以备复活；
   - B 有、两侧都没有：删除。
3. **字段合并** `pick(b, l, r)`：`l` 与 `r` 相等取 `l`；`l` 与 `b` 相等取 `r`；`r` 与 `b` 相等取 `l`；否则取 `r`。相等用 `jsonEqual`，「不存在」是一个独立取值。字段为名称、标题、URL、组颜色、`saveDisposition`、`restoreMode`、空间的 `order`，以及集合的 `[spaceId, order]`、卡片的 `[collectionId, order]` 两个整体位置；`extra` 对 B、L、R 的键并集逐键 `pick`，结果为「不存在」的键省略。
4. **删除方位置**（Q-001）：对每个存活的集合，若合并后的 `spaceId` 是被一侧 X 删除的空间，且该集合在 B 中就属于这个空间，则位置改为 X 中该集合的位置；卡片对集合同样处理。X 必然还有这个子项（否则它已在第 2 步被删除）。
5. **复活**：先处理卡片：任何存活卡片的 `collectionId` 指向被 X 删除的集合时，以未删除一侧 Y 的版本（全部字段与 `extra`）复活该集合。再处理集合（含刚复活的）：`spaceId` 指向被 X 删除的空间时，以 Y 的版本复活该空间。第 4 步之后，留在被删除容器里的子项只可能是新增或移入的，所以这里不再判断子项来源。复活的容器里只有存活的子项；它在 B 中原有、被 X 级联删除的子项在第 2 步已经删除。
6. **偏好与未知顶层键**：`preferences` 各字段、`dataExtra`、`envelopeExtra` 按第 3 步合并。
7. **规范排序** 后返回。引擎随后调用 `validateContent`。

`mergeKeepBoth(local, remote)`（首次关联「合并保留两边」，L 由 `projectLibrary(library, null)` 得到）：

1. **配对空间**：对每个名称，取本机中该名称且 `id` 不在 R 中的空间（按本机顺序）、R 中该名称且 `id` 不在 L 中的空间（按 R 顺序），第 k 个配第 k 个；多出的不配对。
2. **改写 L**：属于已配对本机空间的集合改挂到对应的云端空间 `id`，删除已配对的本机空间。
3. **空基线合并**：同 `id` 两侧都有时以「不存在」为 B 值逐字段合并（不同取 R），只在一侧时保留；不产生删除。
4. **本机独有内容排在后面**：对 M 的每个兄弟列表，若其中至少有一个 R 中存在的实体，则把只在 L 中存在的实体按本机相对顺序用 `keysBetween(该列表中 R 实体的最大键, null, n)` 重新赋键；列表里没有 R 实体时保留 L 的键。
5. 规范排序后返回。

### 删除统计与空的判断

- `assessDeletions({ local, remote, merged })`：`inbound = { count: L 中有而 M 中没有的卡片数, total: L 的卡片数 }`，`outbound = { count: R 中有而 M 中没有的卡片数, total: R 的卡片数 }`。
- `exceedsDeletionThreshold({ count, total })`：`count >= 200 || (count >= 50 && count * 2 >= total)`，只用整数运算。
- `countContent(content)` 返回空间、集合、卡片数；首次关联的「空」= `collections === 0`。

## 端口接口

```ts
// src/services/sync/providers/provider.ts
export interface SyncProvider {
  readonly kind: 'tabcove-server';
  /** 不支持条件写的后端以后降级为写后校验；Tab Cove 服务端为 true。 */
  readonly capabilities: { conditionalWrite: boolean };
  verify(): Promise<{ accountLabel: string; maxPayloadBytes: number }>;
  pull(ifNoneMatch?: string): Promise<
    | { status: 'ok'; version: string; payload: Uint8Array }
    | { status: 'not-modified'; version: string }
    | { status: 'absent' }>;
  push(payload: Uint8Array, expected: string | null): Promise<
    | { ok: true; version: string }
    | { ok: false; reason: 'conflict'; remoteVersion: string | null }>;
}
/** 网络与 HTTP 失败一律以它抛出，失败信息已结构化。 */
export class SyncProviderError extends Error { failure: SyncFailure; /* 构造函数里赋值，不用参数属性 */ }

// src/services/sync/engine.ts
export interface LocalLibraryPort {
  /** 等同 repository.get({ readOnly: true })：键不存在时返回未持久化的空库（revision 0）。 */
  read(): Promise<LibraryDocument>;
  applySynced(next: SyncedLibraryContent, expectedRevision: number): Promise<ApplySyncedResult>;
}
export interface SyncSettingsStore { load(): Promise<unknown>; save(record: TabCoveSyncRecord): Promise<void> }
export interface SyncBaselineStore { load(): Promise<unknown>; save(record: SyncBaselineRecord): Promise<void>; clear(): Promise<void> }
export interface Clock { now(): number }                       // 毫秒时间戳
export interface HostPermissionPort { contains(pattern: string): Promise<boolean>; remove(pattern: string): Promise<void> }
export interface SyncEnginePorts {
  createProvider(connection: SyncConnection, deviceId: string): SyncProvider;
  library: LocalLibraryPort;
  settings: SyncSettingsStore;
  baseline: SyncBaselineStore;
  clock: Clock;
  permissions: HostPermissionPort;
  createId(): string;                                         // deviceId、linkId；background 传 nanoid
}
```

存储端口的 `load()` 返回 `unknown`，由引擎校验结构：`tabCoveSync` 无法识别时按未连接处理（`deviceId` 合法则保留）；基线记录无法识别时按首次关联处理。

## repository 写回入口与提交回调

```ts
export type SyncedLibraryContent = Pick<LibraryDocument, 'spaces' | 'preferences'>;
export type ApplySyncedResult = { status: 'applied'; revision: number } | { status: 'conflict'; revision: number };
export type LibraryCommitSource = 'command' | 'import' | 'sync' | 'initialize';
export interface LibraryRepositoryOptions { onCommit?(event: { source: LibraryCommitSource; revision: number }): void }
export function createLibraryRepository(storage, id, initialSpaceName = 'Personal', options: LibraryRepositoryOptions = {})
```

- `applySynced(next, expectedRevision)` 在 `serial` 内执行：`read(false)` 读当前文档（键不存在时得到 revision 0 的空库，不写入；读失败、损坏、不支持的版本照常抛 `AppError`，不写入）；`current.revision !== expectedRevision` 时返回 `{ status: 'conflict', revision: current.revision }`，不写入；否则组装 `{ schemaVersion: 1, revision: expectedRevision + 1, spaces, preferences }`，`revision` 不是安全整数时抛 `INVALID_INPUT`，`validateLibrary` 后 `write`，返回 `applied`。
- `onCommit` 在每次 `write` 成功之后同步调用：`mutate` 为 `command`（浏览器操作里的 `tabs:save`、`preferences` 也走 `mutate`），`importBackup` 为 `import`，`applySynced` 为 `sync`，`read` 的初始化写入为 `initialize`。回调抛出的异常被吞掉，不影响写入结果。
- `get`、`mutate`、`importBackup` 的行为与错误不变；不传第 4 个参数的现有调用方（测试、预览）不受影响。

## 同步引擎

### 对外接口

```ts
export type SyncTrigger = 'local-change' | 'alarm' | 'startup' | 'extension-updated' | 'workspace-visible' | 'manual';
export interface SyncEngine {
  status(): Promise<SyncStatusView>;
  run(trigger: SyncTrigger): Promise<SyncStatusView>;
  connect(request: SyncConnectRequest): Promise<SyncConnectResult>;
  resolveFirstLink(choice: SyncFirstLinkChoice): Promise<SyncStatusView>;
  resolveDeletion(decision: SyncDeletionDecision): Promise<SyncStatusView>;
  disconnect(): Promise<SyncStatusView>;
}
export function createSyncEngine(ports: SyncEnginePorts): SyncEngine;
```

### 串行与补跑

- 引擎内部一条 Promise 队列串行执行全部操作。`run` 时若已有同步在运行，记下补跑请求（保留优先级最高的触发：`manual` > `extension-updated` > 其他）并返回正在运行的那次的结果；那次结束后执行一次补跑。`connect`、`resolve*`、`disconnect` 排在当前操作之后。
- 持久化状态为 `syncing` 而内存中没有正在运行的同步，说明上一个 service worker 中途被回收：门控时按 `idle` 处理。

### 一轮同步

`run` 先做门控：未连接 → 返回 `disconnected`；`status.canAutoRun`（见下表）不允许且触发不是 `manual`/`extension-updated` → 返回当前状态；`retryAt` 未到且失败种类是 `rate-limited` → 返回当前状态（手动也一样）；`workspace-visible` 且距 `lastAttemptAt` 不足 15 秒 → 返回当前状态；`permissions.contains(hostPermissionPattern(origin))` 为假 → `needs-reauthorization`。随后写入 `phase: 'syncing'`、`lastAttemptAt`，最多执行 3 轮 `pass`：

1. 读基线记录；缺失、无法识别或 `linkId` 不等于当前连接 → 首次关联（`firstLinkPass`）。
2. `library.read()`（`STORAGE_READ_FAILED` → `storage-failed`；`INVALID_INPUT`、`UNSUPPORTED_SCHEMA` → `local-unavailable`）。
3. 有 `base` 时 `provider.pull(record.remoteVersion)`：
   - `absent` → 清除基线，转首次关联；
   - `not-modified` → R = `base`，不使用 `pending`；本轮成功时清理旧的 `pending`；
   - `ok` → `decodePayload`：`unsupported` → `needs-upgrade`；`invalid` → `remote-invalid`；若 `pending` 存在且 `sameContent(R, pending.content)`，把 `pending` 提升为基线（`base = pending.content`、`remoteVersion = R 的版本`、`localRevision = pending.localRevision`）并立即写入记录。
   `base` 为 `null`（首次关联推送尚未确认）时不带 `If-None-Match` 拉取：拉到的内容与 `pending` 相同就提升，否则转首次关联。
4. 快速路径：`not-modified` 且 `local.revision === record.localRevision` → 成功，不写回、不推送，保留已确认基线，只更新状态里的 `lastSuccessAt`。
5. `L = projectLibrary(local, B)`；`not-modified` 且 `sameContent(L, B)` → 同上成功。
6. `M = mergeContent(B, L, R)`；`validateContent(M)` 失败 → `merge-invalid`。
7. 删除保护：除非状态里的删除确认已确认且身份（R 的版本、`local.revision`）相同，否则 `assessDeletions`；超过阈值 → `awaiting-deletion`（记录身份与统计），本轮结束。
8. `needPush = !sameContent(M, R)`；`needWrite = !sameLibraryContent(restoreContent(M), local)`。`needPush` 时先 `encodeDocument(createDocument(M, deviceId, now))`，字节数 > `connection.maxPayloadBytes` → `payload-too-large`，本轮结束（此时什么都没写）。
9. `needWrite` → `applySynced(restoreContent(M), local.revision)`；`conflict` → 下一轮 `pass`。
10. `needPush` → 先写基线记录 `{ ...record, pending: { content: M, localRevision: 写回后的 revision } }`，再 `push(bytes, R 的版本)`；`conflict` 且 `remoteVersion` 为 `null` → 清除基线转首次关联；`conflict` 带版本 → 下一轮 `pass`。
11. 一次写入新记录 `{ schema: 1, linkId, base: M, remoteVersion: 新版本或 R 的版本, localRevision, syncedAt: now }`（不含 `pending`）；状态 `idle`，清除失败、`failureCount`、`retryAt` 和删除确认。

3 轮用尽 → `retry-exhausted`（可重试）。任何一步抛出的 `SyncProviderError` 或存储异常都在 `run` 里映射为失败状态，此前未执行的写入不再执行。PUT 返回 413 或 403 `CLIENT_OUTDATED` 时，只更新失败状态，保留此前的本机写回和 `pending`，已确认的基线不推进（Q-021）。

### 首次关联

`firstLinkPass(choice?)`：

1. `library.read()`；`provider.pull()`（不带 `If-None-Match`）：`absent` → R = 无；`ok` → 解码，`unsupported`/`invalid` 同上处理。
2. 若有 `pending` 且 R 与之相同 → 提升为基线，回到常规 `pass`（首次关联推送的响应丢失时不再询问）。
3. `localEmpty = countContent(L0).collections === 0`（`L0 = projectLibrary(local, null)`）；`remoteEmpty = !R || 集合数为 0`。
4. 分支：
   - 本机空且 R 存在（不论 R 是否空）→ **采用云端**：`applySynced(restoreContent(R), local.revision)`（冲突 → 重跑本轮），写基线 `{ base: R, remoteVersion: R 的版本 }`；
   - 本机不空、云端空，或两边都空且云端不存在 → **推送本机**：M = L0，写 `pending`（`base: null`），`push(bytes, R ? R 的版本 : null)`；`conflict` → 重新执行首次关联。云端不存在且本机是 revision 0 的空库时，先按 revision 条件写回，固定只读初始化生成的空间 ID；
   - 两边都有集合：没有 `choice`，或 `choice.remoteVersion` 不等于 R 的版本 → `awaiting-first-link`（记录 R 的版本和两边数量）；否则按选择：`use-remote` 同「采用云端」；`use-local` 同「推送本机」但用 `If-Match: R 的版本`；`merge` → `M = mergeKeepBoth(L0, R)`，校验后写回、写 `pending`、`If-Match` 推送。推送 `conflict` → 丢弃这次选择，重新判断。
5. 成功后写入完整基线记录，状态 `idle`。首次推送收到明确的 `conflict` 时，清除临时记录后重新判断，即使两侧内容恰好相同也按首次关联规则处理。首次关联不做删除保护。

`connect(request)`：已连接 → 抛 `AppError('INVALID_INPUT', 'Disconnect sync before connecting again.')`；`permissions.contains` 为假 → `{ connected: false, failure: permission-missing }`；用临时连接对象调用 `verify()`；失败 → `permissions.remove` 后返回 `{ connected: false, failure }`；成功 → 生成 `linkId`（和缺失的 `deviceId`），一次写入 `tabCoveSync`（含 `phase: 'syncing'`），清除基线记录，返回 `{ connected: true, status }`，随后在队列里启动一次 `run('manual')`（不等待其完成）。

`disconnect()`：等当前操作结束；先把 `tabCoveSync` 写成只含 `deviceId` 和 `phase: 'disconnected'` 的记录，再清除基线记录，最后 `permissions.remove`。中途被回收时，残留的基线记录因 `linkId` 不符在下次连接时被忽略并覆盖。alarms 由调度器在收到断开结果后清除。

`resolveDeletion({ decision, remoteVersion, localRevision })`：身份与状态中的删除确认不符 → 直接 `run('manual')` 重新计算；`continue` → 标记 `deletionConfirmed` 后 `run('manual')`；`pause` → `phase: 'paused'`，保留删除统计用于展示。

`resolveFirstLink(choice)`：在队列里执行 `firstLinkPass(choice)`。

### 失败映射与退避

| `SyncFailure.kind` | 来源 | 状态 | 可重试 | 自动重试时间 |
| --- | --- | --- | --- | --- |
| `network` | fetch 抛错、超时、重定向 | `error` | 是 | 退避 |
| `server-error` | 5xx | `error` | 是 | 退避 |
| `rate-limited` | 429 | `error` | 是 | `now + max(30, retryAfterSeconds) 秒`，期间任何触发都不请求 |
| `retry-exhausted` | 3 轮冲突 | `error` | 是 | 退避 |
| `storage-failed` | `tabCoveSync`、IndexedDB 或资料库读写失败 | `error` | 是 | 退避 |
| `unauthorized` | 401 | `credentials-invalid` | 否 | — |
| `account-disabled` | 403 `ACCOUNT_DISABLED` | `account-disabled` | 否 | — |
| `client-outdated` | 403 `CLIENT_OUTDATED` | `needs-upgrade` | 否 | 扩展更新后 |
| `remote-unsupported` | 文档需要升级 | `needs-upgrade` | 否 | 扩展更新后 |
| `permission-missing` | `permissions.contains` 为假 | `needs-reauthorization` | 否 | — |
| `payload-too-large` | 413 或超过 `maxPayloadBytes` | `error` | 否 | — |
| `remote-invalid` | 文档不合法 | `error` | 否 | — |
| `merge-invalid` | M 校验失败 | `error` | 否 | — |
| `local-unavailable` | 本机资料库损坏或版本不支持 | `error` | 否 | — |
| `request-rejected` | 其他 4xx | `error` | 否 | — |
| `unexpected-response` | 成功响应缺 `ETag` 或 JSON 不合约 | `error` | 否 | — |

退避：`failureCount` 每次可重试失败加一，间隔 `min(30 秒 × 2^(failureCount−1), 5 分钟)`，写入 `retryAt`；成功时清零。

### 状态与自动触发

| 状态 | 自动触发（本地修改、alarm、启动、页面可见） | 手动「立即同步」 | 其他可用操作 |
| --- | --- | --- | --- |
| `disconnected` | 不运行，不发请求 | 不可用 | 连接 |
| `idle` | 运行 | 运行 | 断开 |
| `syncing` | 记为补跑 | 记为补跑 | 断开（排队） |
| `error`（可重试） | 运行（`rate-limited` 在 `retryAt` 前除外） | 运行（同左） | 断开 |
| `error`（不可重试） | 不运行 | 运行 | 断开 |
| `awaiting-first-link` | 不运行 | 重新判断 | 三选一、断开 |
| `awaiting-deletion` | 不运行 | 重新计算 | 继续同步、暂不同步、断开 |
| `paused` | 不运行 | 重新计算 | 断开 |
| `needs-upgrade` | 不运行；`extension-updated` 运行 | 运行 | 断开 |
| `needs-reauthorization` | 不运行 | 先由页面重新授权再运行 | 重新授权、断开 |
| `credentials-invalid` | 不运行 | 运行 | 断开 |
| `account-disabled` | 不运行 | 运行 | 断开 |

`manual` 与 `extension-updated` 在所有已连接状态下都运行，只有 `rate-limited` 的 `retryAt` 之前例外。`status.ts` 导出 `canAutoRun(status, trigger, nowMs)`、`phaseForFailure(kind)`、`isRetryable(kind)`、`backoffDelayMs(failureCount)`，引擎和测试共用。

## 存储

### `tabCoveSync`（`storage.local`）

```ts
// src/types/sync.ts
export interface TabCoveSyncRecord {
  schema: 1;
  deviceId: string;                       // nanoid，断开不清除
  connection?: SyncConnection;            // 不存在 = 未连接
  status: PersistedSyncStatus;
}
export interface SyncConnection {
  provider: 'tabcove-server';
  serverOrigin: string;                   // 规范化的源
  accessKey: string;                      // 只在这里出现
  accountLabel: string;                   // keyLabel ?? keyId
  maxPayloadBytes: number;
  linkId: string;                         // 与基线记录对应
  connectedAt: string;
}
export interface PersistedSyncStatus {
  phase: SyncPhase;
  lastSuccessAt?: string; lastAttemptAt?: string;
  failure?: SyncFailure; failureCount?: number; retryAt?: string;
  firstLink?: { remoteVersion: string; local: SyncCounts; remote: SyncCounts };
  deletion?: { remoteVersion: string; localRevision: number; inbound: DeletionStat; outbound: DeletionStat; confirmed?: boolean };
}
export type SyncPhase = 'disconnected' | 'idle' | 'syncing' | 'awaiting-first-link' | 'awaiting-deletion' | 'paused'
  | 'needs-upgrade' | 'needs-reauthorization' | 'credentials-invalid' | 'account-disabled' | 'error';
export interface SyncFailure { kind: SyncFailureKind; status?: number; code?: string; requestId?: string; retryAfterSeconds?: number; at: string }
/** 发给页面的视图：不含 accessKey、linkId、failureCount、confirmed。 */
export interface SyncStatusView extends Omit<PersistedSyncStatus, 'failureCount'> {
  connection?: { serverOrigin: string; accountLabel: string; connectedAt: string };
}
```

- 状态与上次写入的值 `jsonEqual` 时不写，减少 `onChanged` 事件。
- 适配：`syncSettingsStorage = { load: () => storage.local.get(SYNC_KEY) 取值, save: value => storage.local.set({ [SYNC_KEY]: value }) }`。

### IndexedDB 同步基线

- 库名 `tab-cove-sync`，版本 `1`；对象仓库 `baseline`，无 keyPath；唯一一条记录，键为 `'current'`。`onupgradeneeded` 只在版本 0 → 1 时创建仓库。
- 记录：

```ts
export interface SyncBaselineRecord {
  schema: 1;
  linkId: string;
  base: SyncContent | null;               // null：首次关联的推送尚未确认
  remoteVersion: string | null;           // base 对应的 ETag，原样保存
  localRevision: number | null;           // base 写回后本机的 revision
  syncedAt: string | null;
  pending?: { content: SyncContent; localRevision: number };
}
```

- 写入：一个 `readwrite` 事务里 `put(record, 'current')`，在 `oncomplete` 时 resolve，`onerror`/`onabort` 时 reject。读取：`get('current')`。清除：`delete('current')`。值以结构化克隆保存（解码后的对象，不存字节）。
- 不申请 `unlimitedStorage`；配额错误映射为 `storage-failed`。
- 「本机有改动」的持久化（B01）由两部分实现：基线记录里的 `localRevision` 与当前 revision 的比较是权威依据；每次本地提交时重建的 30 秒兜底 alarm 保证 service worker 被回收后仍会补跑。

## 消息类型

```ts
// src/types/messaging.ts 新增
'sync:getStatus': () => Result<SyncStatusView>;
'sync:connect': (request: SyncConnectRequest) => Result<SyncConnectResult>;
'sync:run': (request: SyncRunRequest) => Result<SyncStatusView>;
'sync:resolveFirstLink': (choice: SyncFirstLinkChoice) => Result<SyncStatusView>;
'sync:resolveDeletion': (decision: SyncDeletionDecision) => Result<SyncStatusView>;
'sync:disconnect': () => Result<SyncStatusView>;

// src/types/sync.ts
export interface SyncConnectRequest { serverOrigin: string; accessKey: string }
export type SyncConnectResult = { connected: true; status: SyncStatusView } | { connected: false; failure: SyncFailure };
export interface SyncRunRequest { reason: 'manual' | 'workspace-visible' }
export interface SyncFirstLinkChoice { choice: 'use-remote' | 'use-local' | 'merge'; remoteVersion: string }
export interface SyncDeletionDecision { decision: 'continue' | 'pause'; remoteVersion: string; localRevision: number }
```

- `sync:connect` 在验证并保存配置后返回，首次关联在后台继续；`sync:run` 在这一轮结束后返回；页面对 `workspace-visible` 不等待结果。
- background 在 `sync:connect` 里再次用 `normalizeServerOrigin` 校验地址（开发构建标志取 `import.meta.env.MODE === 'development'`），不合法返回 `INVALID_INPUT`。
- 预期内的同步失败以状态或 `SyncConnectResult` 返回，`Result` 的失败分支只用于输入不合法和意外异常；新增的 `AppError` 英文文案都进 `messages.ts`。

## Tab Cove 服务端 provider

`createTabCoveServerProvider({ origin, accessKey, deviceId, clientVersion, fetch })`，`fetch` 默认 `globalThis.fetch`。每个请求：`Authorization: Bearer <accessKey>`、`X-TabCove-Client-Version: <clientVersion>`（background 传 `browser.runtime.getManifest().version`）、`X-TabCove-Device: <deviceId>`；`cache: 'no-store'`、`credentials: 'omit'`、`redirect: 'error'`；`signal: AbortSignal.timeout(…)`。

| 方法 | 请求 | 成功映射 | 特殊状态 |
| --- | --- | --- | --- |
| `verify()` | `GET /v1/me`，15 秒 | 200 且 JSON 中 `keyId` 为字符串、`maxPayloadBytes` 为正整数、`keyLabel` 为字符串或 `null` → `{ accountLabel: keyLabel ?? keyId, maxPayloadBytes }` | 其余见失败分类 |
| `pull(tag?)` | `GET /v1/library`，有 `tag` 时 `If-None-Match: <tag>`，25 秒 | 200 且有 `ETag` → `{ ok, version: ETag 原样, payload }` | 304 → `{ not-modified, version: ETag ?? tag }`；404 且 `code === 'LIBRARY_NOT_FOUND'` → `{ absent }` |
| `push(bytes, expected)` | `PUT /v1/library`，`If-Match: <expected>` 或 `If-None-Match: *`，`Content-Type: application/octet-stream`，25 秒 | 200 且有 `ETag` → `{ ok: true, version: ETag 原样 }` | 412 → `{ ok: false, reason: 'conflict', remoteVersion: ETag ?? null }` |

`classifyFailure(status, headers, bodyText)`（导出供测试）：读 `x-request-id`；尝试把响应体解析为 JSON 取字符串 `code`；401 → `unauthorized`；403 按 `code` 为 `account-disabled`、`client-outdated`，其余 `request-rejected`；413 → `payload-too-large`；429 → `rate-limited`，`retry-after` 为非负整数时取其值，否则 60；≥ 500 → `server-error`；其余 4xx → `request-rejected`；其他意外状态与缺少必需头的成功响应 → `unexpected-response`。fetch 抛出的任何错误（含超时 `TimeoutError`、`redirect: 'error'` 引起的 `TypeError`）→ `network`。响应 JSON 中不认识的字段和不认识的头一律忽略。

## background 装配与调度

### 装配

```ts
// src/entrypoints/background/index.ts（变更后）
let forwardCommit: (event: LibraryCommitEvent) => void = () => {};
const repo = createLibraryRepository(libraryStorage, nanoid, browser.i18n.getMessage('defaultSpaceName'), { onCommit: event => forwardCommit(event) });
forwardCommit = registerSync(repo).notifyCommit;
```

`registerSync(repo)`（`modules/sync/index.ts`）同步地：创建引擎（Chrome 端口：`syncSettingsStorage`、`syncBaselineStorage`、`browser.permissions.contains/remove`、`Date.now`、`nanoid`、provider 工厂）；创建调度器；注册 6 条 `sync:*` 消息（经现有 `result` 包装）、`browser.alarms.onAlarm`、`browser.runtime.onStartup`、`browser.runtime.onInstalled`。

### 调度器

`createSyncScheduler({ engine, alarms, timers, isConnected })`，`alarms` 与 `timers` 是端口（Chrome 实现与测试替身）：

| 名称 | 创建时机 | 参数 | 到期动作 |
| --- | --- | --- | --- |
| 内存防抖 | `onCommit` 来源为 `command` 或 `import` 且已连接 | 3000 毫秒，每次提交重置 | `engine.run('local-change')` |
| `tab-cove-sync-soon` | 同上，每次提交重建 | `delayInMinutes: 0.5` | `engine.run('alarm')` |
| `tab-cove-sync-periodic` | 连接成功、浏览器启动、扩展安装或更新时（已连接） | `periodInMinutes: 5` | `engine.run('alarm')` |
| `tab-cove-sync-retry` | 运行结果带 `retryAt` | `when: retryAt` | `engine.run('alarm')` |

- `onCommit` 来源为 `sync` 或 `initialize` 时什么都不做；未连接时不建任何 alarm、不设定时器。
- 每次运行后：成功则清除 `tab-cove-sync-soon` 与 `tab-cove-sync-retry`；带 `retryAt` 则重建 `tab-cove-sync-retry`。
- 断开成功后清除全部三个 alarm 和内存定时器。
- `runtime.onStartup` → 已连接时重建 periodic，`run('startup')`；`runtime.onInstalled` → 已连接时重建 periodic，`reason === 'update'` 时 `run('extension-updated')`，否则 `run('startup')`。
- 页面在挂载和 `visibilitychange` 变为可见时发 `sync:run({ reason: 'workspace-visible' })`，15 秒节流在引擎门控里实现。

## manifest 与权限

```ts
// wxt.config.ts
manifest: ({ mode }) => ({
  name: '__MSG_extensionName__',
  description: '__MSG_extensionDescription__',
  default_locale: 'en',
  permissions: ['tabs', 'storage', 'tabGroups', 'favicon', 'alarms'],
  optional_host_permissions: mode === 'development'
    ? ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*']
    : ['https://*/*'],
  action: { default_title: '__MSG_actionTitle__' },
}),
```

- 生产构建 = `wxt build`/`wxt zip`（`mode` 为 `production`）；开发构建 = `wxt`（`pnpm run dev`）或显式 `--mode development`。不加 `host_permissions`。WXT 开发服务器自身会加入 `http://localhost/*` 等开发用权限（C3），与本设计无关，只出现在开发构建。
- 页面端的地址校验同样以 `import.meta.env.MODE === 'development'` 作为开发构建标志；`normalizeServerOrigin` 接收 `{ allowInsecureLocal }` 参数，本身不读环境。
- 匹配模式：`hostPermissionPattern(origin) = <protocol>//<hostname>/*`，不含端口（Q-006）。
- `permissions.request` 只在 `SyncDialog` 的「连接」「重新授权」点击处理函数里调用，而且必须是处理函数里的第一个 `await`：同步完成地址和 key 的本地校验后立即调用，之后才发 `sync:connect` 或 `sync:run`。background 只调用 `permissions.contains`（每次同步前）和 `permissions.remove`（连接验证失败、断开）。

## 界面

### 入口与页脚

- `App.tsx` 页脚在「数据管理」按钮之后放「同步」按钮（`IconCloud`，与现有按钮同样的 `title`、`aria-label` 和 `.label`），带状态点：空闲为成功色，等待处理和错误为警示色，同步中为动画。折叠侧栏时只显示图标。关闭面板后用 `requestAnimationFrame` 把焦点还给按钮（与数据管理一致）。
- `local-status`：未连接显示原文案「Saved on this device」；已连接时依次显示「Syncing…」「Synced {time}」或「Sync needs attention」。
- `useEffect`（`App.tsx:51-57`）里另外监听 `SYNC_KEY` 的 `storage.onChanged` 调用 `useSync.getState().load()`；挂载和可见时调用 `requestSync('workspace-visible')` 并忽略失败。

### 页面状态

`src/store/sync.ts`：`createSyncState({ getStatus })` 返回 zustand store `{ status?: SyncStatusView; error?: string; load(): Promise<void> }`，用请求代次防止慢响应覆盖新状态（同 `createWorkspace`）；`useSync = createSyncState({ getStatus: getSyncStatus })`。`src/services/syncClient.ts` 用 `unwrap` 同样的方式封装 6 条消息。

### 面板

`SyncDialog.tsx`：Mantine `Modal`，写法与 `DataTransferDialog` 一致（`centered`、`radius="lg"`、忙时禁止关闭、`role="status"`/`role="alert"`）。

| 状态 | 内容 | 操作 |
| --- | --- | --- |
| 未连接 | 地址 `TextInput`（占位为本地化的「https://服务器地址」）、key `PasswordInput`（格式提示）、同步范围与隐私说明 | 连接 |
| 连接中（页面本地） | 进度 | — |
| 同步中 | 进度、上次同步时间 | 断开 |
| 空闲 | 服务器地址、显示名、上次同步时间 | 立即同步、断开 |
| 等待首次关联选择 | 两边空间、集合、卡片数；三个单选项，默认合并保留两边 | 确定（覆盖类再弹确认：提示备份并提供「下载备份」）、断开 |
| 等待删除确认 | 流入、流出各自的删除数与总数 | 继续同步、暂不同步 |
| 已暂停 | 待删除数量；可请管理员回滚，或断开后重新连接选「用本机覆盖云端」 | 立即同步、断开 |
| 需要升级 | 升级说明（指向 README 的手动更新） | 立即同步、断开 |
| 需要重新授权 | 需要重新允许访问该服务器 | 重新授权、断开 |
| 凭据无效 | key 无效或已被吊销，断开后用新 key 重新连接 | 断开 |
| 账号已停用 | 联系管理员 | 立即同步、断开 |
| 错误 | 按失败种类的说明、`code`、请求 ID、可重试时的预计重试时间 | 立即同步、断开 |

断开确认文案：云端数据会保留，本机资料库不变。地址、显示名、`code`、请求 ID 原样显示。

### 下载备份与导入提示

- `backupFile.ts` 导出 `downloadLibraryBackup(): Promise<void>`：`getLibrary({ readOnly: true })` + `getUiPreferences()` + `serializeBackup` + 原 `download`。`DataTransferDialog.exportBackup` 改为调用它，行为不变。
- `DataTransferDialog` 预览在 `useSync` 的 `status.connection` 存在时，在导入方式说明之后显示一行「Sync is on: the imported result will sync to the cloud and your other devices.」。

### 文案

新增的英文键进 `messages.ts`，每条带简体与繁体译文，动态内容用命名占位符（`{time}`、`{count}`、`{total}`、`{origin}`、`{code}`、`{requestId}`）。`tests/i18n.test.mjs` 现有的占位符与双译文检查自动覆盖新条目。

### 预览替身

`tests/preview/runtime.ts`：

- `browser.permissions` 存根：`request` 返回 `true`（URL 带 `?permission=deny` 时返回 `false`），`contains` 返回当前授予状态，`remove` 撤销。
- `sendMessage` 处理 6 条 `sync:*` 消息：内存状态机，`sync:connect` 延迟 1.5 秒后进入 `syncing`、再进入 `idle`；其余消息按状态表转移；状态变化时通过 `storageListeners` 发出 `{ tabCoveSync: {} }`。
- `?sync=<状态>` 预置状态，取值：`disconnected`、`syncing`、`idle`、`awaiting-first-link`、`awaiting-deletion`、`paused`、`needs-upgrade`、`needs-reauthorization`、`credentials-invalid`、`account-disabled`、`error-network`、`error-server`、`error-rate-limited`、`error-payload-too-large`、`error-remote-invalid`。替身里的地址用 `https://203.0.113.10`，key 用明显的假值。

## 决策与替代方案

| 决策 | 采用 | 没采用 | 理由 |
| --- | --- | --- | --- |
| 排序键 | 自行实现 | 依赖 `fractional-indexing` | 排序键方案属于格式（ADR 0003 #5），不能随依赖升级而变（Q-012） |
| 公共子序列 | 名次序列的最长递增子序列，O(n log n) | 动态规划 O(n·m) | ID 唯一，两者等价；大集合不会退化 |
| 推送幂等 | 基线记录里的 `pending` | 接受偶发的只改键推送 | 第 8 步要求不重复推送（Q-005） |
| 状态持久化 | 全部写入 `tabCoveSync` | 只放内存 | service worker 随时被回收，等待中的选择和确认不能丢 |
| 权限匹配模式 | 不含端口 | 带端口 | 文档语法不含端口（Q-006） |
| `sync:connect` 返回时机 | 验证并保存后立即返回 | 等首次关联完成 | 首次关联可能要等用户选择或长时间上传 |

## 兼容、迁移与回滚

- 首次安装或更新：没有 `tabCoveSync` 记录即未连接，行为与旧版相同；manifest 新增项不产生权限警告。
- 回滚到旧版扩展：旧版不认识 `tabCoveSync`、IndexedDB `tab-cove-sync` 和同步 alarms，全部被忽略；`tabCoveLibrary` 格式不变，资料库照常可用。再次升级后按已保存的连接继续（基线仍有效）。
- 同步文档 v1 发布后：后续版本只做 ADR 0003 允许的兼容变化；不兼容变化必须升级 `formatVersion`，旧版进入需要升级。

## 风险与缓解措施

| 风险 | 缓解 |
| --- | --- |
| Chrome 在 fetch 30 秒拿不到响应时可能回收 service worker，慢网络下推送大资料库会中途失败 | 请求超时 25 秒，失败作为可重试错误；回收后由兜底 alarm 和幂等规则收敛；在第 11 步记录实测上传耗时 |
| 合并实现错误悄悄丢数据 | 规格的每条 Scenario 都有测试；固定种子的随机收敛测试；写回和推送前 `validateContent`；大规模删除保护；云端版本历史可回滚 |
| 同一把 key 的多台设备共享每分钟 60 次额度，连续编辑时可能 429 | 本地修改 3 秒防抖、页面可见 15 秒节流；遵守 `retry-after`，期间不发请求 |
| 同一位置反复插入使排序键变长 | 每次插入只增长约一个字符；载荷上限兜底；不设单键长度上限，避免合法文档被拒 |
| 权限覆盖该主机所有端口 | 只为用户填写的主机申请，断开即撤回；在 README 说明 |
| IndexedDB 不可用或配额不足 | 映射为 `storage-failed` 可重试错误，不写回、不推送，资料库不受影响 |
| 预览替身与真实 background 行为不一致 | 预览只用于界面状态截图；流程正确性由引擎测试与真机验证负责 |

## 测试策略

| 层 | 手段 | 文件 | 运行方式 |
| --- | --- | --- | --- |
| 内核（第 1 组） | 纯函数单测；固定种子收敛测试 | `tests/sync-order-key.test.mjs`、`tests/sync-document.test.mjs`、`tests/sync-merge.test.mjs`、`tests/sync-convergence.test.mjs` | `pnpm run test` |
| 状态与地址（第 2 组） | 地址规范化、状态规则、记录结构校验 | `tests/sync-status.test.mjs` | `pnpm run test` |
| 写回入口（第 2 组） | 内存存储 | `tests/sync-repository.test.mjs`；原有 `tests/library*.test.mjs` 保持通过 | `pnpm run test` |
| 引擎（第 2 组） | `memoryProvider` + 两台模拟设备（各自的内存资料库、内存基线、内存配置）+ 可控时钟 | `tests/sync-engine.test.mjs` | `pnpm run test` |
| provider（第 3 组） | 注入假 `fetch` 断言请求与分类 | `tests/sync-provider.test.mjs` | `pnpm run test` |
| 契约（第 3 组） | 对本机开发服务端的真实请求 | `tests/sync-provider-contract.test.mjs` | 默认跳过；设置 `TAB_COVE_SYNC_CONTRACT_ORIGIN` 与 `TAB_COVE_SYNC_CONTRACT_KEY` 后运行 |
| 调度器（第 3 组） | 假定时器与假 alarms | `tests/sync-scheduler.test.mjs` | `pnpm run test` |
| 页面状态（第 4 组） | 注入端口的 zustand store | `tests/sync-ui-state.test.mjs`；`tests/i18n.test.mjs` 覆盖新文案 | `pnpm run test` |
| 界面（第 4 组） | 隔离预览逐状态截图 | `tests/preview/runtime.ts` | `pnpm run preview:ui` |
| 真机（第 3–5 组） | 手工 | `validation.md` | Chrome 加载构建产物 |

**契约测试**：两个环境变量缺一即 `test.skip`，跳过原因写明需要的变量名。key 必须属于一个还没有资料库的新用户（第 9 步用服务端 `pnpm cli user:create`、`key:create` 发放）；测试按顺序覆盖：`verify` 200；`pull` 404 `LIBRARY_NOT_FOUND` → `absent`；`push(·, null)` 200；`pull` 200 字节原样且 `ETag` 一致；`pull(ETag)` 304；`push(·, 旧 ETag)` 412 带 `ETag`；`push(·, null)` 412；用原始 `fetch` 发不带条件头的 PUT 得 428 并经 `classifyFailure` 得到 `request-rejected`；错误 key 的 `verify` 得 401 → `unauthorized`；12582913 字节载荷得 413 → `payload-too-large`。测试代码、断言信息和输出里只出现环境变量名，不打印地址和 key。

**引擎场景**（第 8 步的 10 类场景）对应 tasks 2.3–2.10；每个场景断言 provider 收到的请求序列、两台设备的资料库、云端内容和基线记录。

**真机手工**：未配置时 service worker 网络面板没有请求、`chrome.alarms.getAll()` 为空；权限弹窗只列出所填主机；连接 → 首次推送 → 修改后自动同步、服务端 `library:history` 出现新版本 → 断开后权限撤回；`chrome://serviceworker-internals` 停止 service worker 后收敛；扩展重新加载后配置仍在；manifest 前后差异只有 `alarms` 与 `optional_host_permissions`。

## 未解决的 Non-blocking 事项

无。
