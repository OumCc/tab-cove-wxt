# 远程同步插件端调研记录

## 审阅摘要

- 调研缘由：同步落地计划第 3 步。服务端协议 `add-sync-api` 已批准（server `8b7cb24`），扩展端要在写代码前定死同步文档格式、合并规则、同步流程与实现落点。格式和合并规则发布后只能向后兼容，合并写错就是悄悄丢数据。
- 目标：把决策表 A01–A16、B01–B13、本仓库 CONTEXT.md 与 ADR 0001–0003 落成可测试的规格；HTTP 协议只引用服务端规格与「协议速查」，不重新定义。
- 已确认结论：本机优先、整库三方合并、远端胜出、删除胜出、复活容器、未知字段随基线携带、首次关联与删除保护的阈值、权限与不内置地址等全部沿用决策表，不重问。调研另发现 14 项需要在规格中定下的事实（Q-005 至 Q-018），已按证据给出处理方式。
- 范围与边界：同步文档、投影与还原、排序键、三方合并、引擎、首次关联、删除保护、服务端 provider、配置与基线存储、background 消息与定时、manifest 权限、同步面板与三语文案、README 与现有规范修订；不改服务端，不改本地模型 v1 与备份格式，不新增依赖。
- Blocking 问题：Q-001 至 Q-003 已由用户回答；Q-004（Non-blocking）已由用户回答。第 7 步发现的排序键边界 Q-019、Q-020 也已由用户批准。没有 OPEN 的问题。
- 下一步条件：proposal、specs、design、tasks 已按本记录编写；`openspec validate --strict` 通过后等待用户审批，批准前不改业务代码。

## 输入清单

| ID | 来源 | 格式 | 版本或日期 | 位置或章节 | 状态 |
| --- | --- | --- | --- | --- | --- |
| P1 | 同步落地执行计划 | Markdown | server `55047b4`，2026-11-24 | `../tab-cove-server/docs/sync-rollout-plan.md` 第 3 节方案基线、第 6 节第 3 步；第 7–11 步的提示词与验收用于对齐任务分组 | 已读取 |
| U1 | 决策表「结论」列 | Markdown 表格 | 同 P1 | P1 第 4 节 A01–A16、B01–B13 | 已确认，不重问 |
| U2 | 扩展领域术语 | Markdown | wxt `cb7deef` | `CONTEXT.md` | 已确认 |
| U3 | 扩展 ADR | Markdown | wxt `1cfe82a` | `docs/adr/0001`–`0003` | 已确认 |
| U4 | 本次提示词 | 纯文本 | 2026-11-24 | 范围、9 类边界 Scenario、design 必答项、tasks 五组 | 已确认 |
| U5 | 用户对 Q-001 至 Q-004 的回答 | 问答 | 2026-11-24 | 本文「决策记录」 | 已确认 |
| A1 | 服务端协议规格（已批准） | Markdown | server `8b7cb24` | `../tab-cove-server/openspec/changes/add-sync-api/specs/sync-api/spec.md` | 已读取；`admin-cli`、`library-retention` 只涉及运维，插件端只用到回滚语义（B11） |
| A2 | 服务端协议速查 | Markdown | 同 A1 | `../tab-cove-server/openspec/changes/add-sync-api/design.md`「协议速查」 | 已读取，插件规格唯一引用来源 |
| C1 | 扩展源码与测试 | TypeScript | v0.0.4，main `cb7deef` | `src/`、`tests/`、`wxt.config.ts`、`package.json` | 已核查 |
| C2 | 现有规范 | Markdown | 同 C1 | `openspec/specs/` 四份 | 已核查 |
| C3 | WXT 依赖源码 | JavaScript / d.ts | wxt 0.21.5 | `node_modules/wxt/dist/types.d.mts`（`UserManifestFn`、`ConfigEnv.mode`）、`dist/internal/manifest.mjs`（`addDevModeCsp`） | 已核查 |

## 需求理解

### 已确认行为

- [USER] 本机资料库是权威数据，同步是可选的后台对账；不配置同步时行为与现在完全一样，没有任何网络请求和新的权限提示（P1 3.2，第 9 步验收）。
- [USER] 同步文档独立于备份格式，`format: "tab-cove-sync"`、`formatVersion: 1`、`enc: "none"`，gzip 后整体上传；本地模型 v1 不改，扁平的「父级 + 排序键」只在同步层（P1 3.3，A01，A08）。
- [USER] 同步范围：空间、集合、卡片、顺序、组颜色、`saveDisposition`、`restoreMode`；不同步界面偏好、`revision`、`schemaVersion`、网站图标（A02）。
- [USER] 合并：B/L/R 逐实体逐字段；位置作为一个字段；冲突远端胜出；删除胜出；删除容器时复活容器并只放新增和移入的内容，逐级往上；排序键相同时按 `id` 排（ADR 0002，A03–A05）。
- [USER] 未知字段随同步基线携带并参与合并，不进本机资料库；更高 `formatVersion` 或未知 `enc` 进入「需要升级」；文档不合法时不写回、不推送（ADR 0001、0003，A08）。
- [USER] 首次关联：「空」= 一个集合都没有，云端 404 也算空；一边空直接拉或推；两边都有数据三选一，默认合并保留两边，覆盖类二次确认并提示备份；基线丢失按首次关联；合并保留两边按名称一对一配对空间（A06）。
- [USER] 大规模删除保护：只数卡片，流入按本机总数、流出按云端总数算比例，≥ 200 张或（≥ 50% 且 ≥ 50 张）暂停；「继续」只对这一次待处理的合并有效（A07）。
- [USER] 地址只接受源，生产 `https://*/*`、开发另加 `http://localhost/*`、`http://127.0.0.1/*`；连接时在页面申请，断开或更换时撤回，每次同步前检查；不内置默认地址，公开仓库不出现真实地址和 key（A09）。
- [USER] 触发：本地修改后防抖 3 秒（内存计时）、30 秒兜底 alarm、每 5 分钟 alarm、打开或切回工作台、手动；浏览器启动和安装更新时重新注册 alarms 并同步一次（B01）。
- [USER] 存储：同步基线、远端版本、上次同步时间在 IndexedDB 同一条记录一次写入；`tabCoveSync` 只放配置和展示用状态；不申请 `unlimitedStorage`；key 不进 `storage.sync` 和备份；断开清除 key、基线和状态，撤回权限，保留 deviceId（B02、B03、B05）。
- [API] 客户端义务：每个请求带 `X-TabCove-Client-Version` 与 `X-TabCove-Device`；`cache: 'no-store'`；ETag 不透明；写入前用 `maxPayloadBytes` 检查大小；404 `LIBRARY_NOT_FOUND` 表示云端为空；412 带 `ETag` 重新拉取合并、不带 `ETag` 表示云端没有资料库；401、403、429、5xx 与其他 4xx 分别处理；不认识的错误码按状态码大类处理（A2「客户端义务」）。

### 验收标准

- [USER] U4：`add-remote-sync` 用 research-first，`validate --strict` 通过；合并表每一行与 9 类边界都有 Scenario；`local-persistence` 的 MODIFIED 完整复制原 Requirement；design 回答提示词第 3 点的每一项；tasks 分五组且每项带验证条件；`src/`、`tests/`、`wxt.config.ts` 没有改动。

### 范围内

见审阅摘要「范围与边界」。

### 范围外

- [USER] 服务端改动；WebDAV 等其他同步方式（B04）；端到端加密（A01）；只同步部分空间（A02）；增量同步；注册与账号绑定；Firefox 和移动端。
- [USER] 依赖：默认不新增（P1 5.6）；本变更不提出新依赖（Q-012）。

## 视觉证据

| ID | 来源图片 | 关联模块或需求 | 检查发现 | 访问状态 |
| --- | --- | --- | --- | --- |
| — | 无原型图 | 同步面板 | 沿用现有侧栏页脚按钮与 `DataTransferDialog` 的 Mantine `Modal` 写法；状态截图在第 10 步用 `tests/preview` 产生 | 不适用 |

## 当前实现

| 证据 | 路径与符号 | 当前行为 | 相关性 |
| --- | --- | --- | --- |
| [CODE] | `src/types/core.ts`：`LibraryDocument`、`Collection.groupColor?`、`LibraryCommand`、`ErrorCode` | 嵌套数组模型；组颜色可缺省；`collection:merge` 是一条命令 | 投影与还原的输入输出；合并看不到「合并集合」这个操作 |
| [CODE] | `src/services/libraryModel.ts`：`validateLibrary` | 三类实体共用一个 ID 集合（全局唯一）；名称和标题去空白后非空；URL 只允许 http/https 且首尾无空白；组颜色在 `GROUP_COLORS` 内；`spaces` 可以为空数组 | 远端文档校验与 M 的校验沿用这些规则；合并结果没有空间仍然合法（Q-010） |
| [CODE] | `src/services/libraryModel.ts`：`applyCommand` 的 `collection:merge` | 来源卡片追加到目标末尾，删除来源集合 | 一侧合并集合、另一侧往来源集合里新增卡片的边界（A05） |
| [CODE] | `src/services/libraryRepository.ts`：`createLibraryRepository`、`serial`、`read` | 所有写入经一个串行队列；读到 `undefined` 才初始化 Personal 空间（`readOnly` 时不写）；`importBackup` 的替换带 `expectedRevision`；没有提交回调 | 新写回入口复用队列与校验；本机改动的标记需要一个提交回调 |
| [CODE] | `src/services/libraryBackup.ts`：`applyImport` | 替换导入沿用备份里的 ID，`revision` 取当前值加一；追加导入为每个实体换新 ID | 导入之后下一次同步的行为（替换按 ID 与基线比对，追加全部是新增） |
| [CODE] | `src/entrypoints/background/index.ts`；`modules/tabOperations/service.ts:79,94` | 监听器在 `defineBackground` 内同步注册；`browser:operate` 的保存会话和「记住打开方式」也调用 `repo.mutate` | 只在 `library:mutate`/`library:import` 处理函数里标记改动会漏掉这两类写入（Q-007） |
| [CODE] | `src/entrypoints/background/index.ts`：`result` | 非 `AppError` 一律映射为 `BROWSER_OPERATION_FAILED` 和固定英文文案 | 同步消息需要结构化的失败信息（Q-011） |
| [CODE] | `src/types/messaging.ts`：`ProtocolMap` | 7 条消息，`@webext-core/messaging` 类型化 | 新增同步消息；预览替身同样要实现 |
| [CODE] | `src/utils/storage/index.ts`：`LIBRARY_KEY` | `storage.local` 的 `tabCoveLibrary` | `tabCoveSync` 与之并列 |
| [CODE] | `src/entrypoints/tabCove/App.tsx:51-57` | 监听 `storage.onChanged` 的 `tabCoveLibrary` 刷新资料库；`visibilitychange` 时重新加载 | 同步写回对页面等同于「另一个页面改了资料库」；切回工作台的触发点 |
| [CODE] | `src/entrypoints/tabCove/App.tsx:208-216`；`App.tsx:223` | 侧栏页脚有外观、语言、设置、数据管理、折叠按钮和「Saved on this device」；没有空间时显示创建空间的空状态 | 同步入口位置；合并删光空间后的界面 |
| [CODE] | `src/entrypoints/tabCove/components/DataTransferDialog.tsx`：`download`、`exportBackup` | 数据管理弹窗，下载备份逻辑是组件内部函数；替换模式有覆盖提示 | 首次关联覆盖确认需要「先下载备份」；已连接时导入提示（Q-004） |
| [CODE] | `src/i18n/core.ts`：`translate`、`translateError`；`src/i18n/messages.ts` | 英文原文作键，简繁两种译文；后台错误按英文文案查词典，查不到显示通用提示 | 同步文案必须进词典；状态由页面按结构渲染（Q-011） |
| [CODE] | `tests/*.test.mjs`、`package.json` `test` | `node --test` 直接导入 `.ts`（Node 24.12 类型剥离）；共 8 个测试文件 | 同步内核与引擎测试沿用；源码只能用可擦除的 TS 语法（Q-013） |
| [CODE] | `tests/preview/server.mjs`、`tests/preview/runtime.ts` | Vite 预览把 `wxt/browser` 与 `types/messaging.ts` 替换为 `runtime.ts` | 同步预览替身的落点 |
| [CODE] | `wxt.config.ts`；`.output/chrome-mv3/manifest.json` | 静态 manifest，权限 `tabs`、`storage`、`tabGroups`、`favicon`，没有 host 权限 | 改为按 `mode` 生成的函数 |
| [CODE] | C3 `types.d.mts`：`UserManifestFn = (env: ConfigEnv) => UserManifest`，`ConfigEnv.mode` 默认 `wxt` 为 `development`、`wxt build` 为 `production`；`manifest.mjs`：`addDevModeCsp` 在开发服务器下添加去掉端口的 `http://localhost/*` | manifest 可以按构建模式区分；不带端口的匹配模式覆盖该主机所有端口 | 开发与生产构建的权限差异；权限匹配模式（Q-006） |
| [CODE] | `package.json` | 依赖含 `nanoid` ^6，没有排序键相关依赖 | B05 设备标识；排序键自行实现（Q-012） |
| [CODE] | `README.md:23,36,82` | 「无云同步」「联网同步不在首版范围」「无账号、云端备份或自动同步」 | 第 4 组更新 |
| [CODE] | `openspec/specs/local-persistence/spec.md`「本机离线持久化」「跨页面一致性」 | 含「核心整理操作不依赖登录、远端 API、云同步或遥测」；串行写入描述只覆盖命令和导入 | 两条 MODIFIED |
| [CODE] | `openspec/specs/data-portability/spec.md`「完整备份」「两种导入方式」 | 未说明备份不含同步配置；替换导入没有同步相关提示 | 两条 MODIFIED（B03、Q-004） |
| [CODE] | `openspec/specs/local-tab-workspace`、`browser-tab-operations` | 「不要求创建账号」「不展示范围外功能的空按钮」「先持久化再关闭」 | 逐条核对后无需修改：key 不是账号，同步入口属于范围内，同步不改变本地保存与关闭顺序 |

## 契约映射

| 用户动作 | 请求或输入 | 响应或状态 | UI 或系统结果 | 证据 |
| --- | --- | --- | --- | --- |
| 填地址和 key 后点击连接 | 页面在点击处理中调用 `permissions.request`；background `GET /v1/me`，带 `Authorization: Bearer <key>`、`X-TabCove-Client-Version`、`X-TabCove-Device` | 200 `{ userId, keyId, keyLabel, maxPayloadBytes }`；401；403 `CLIENT_OUTDATED`/`ACCOUNT_DISABLED`；429 `retry-after`；5xx、网络错误 | 成功才保存配置并开始首次关联；失败不保存、撤回刚授予的权限并显示原因 | [API] A1「access key 鉴权」「查询当前身份」；[USER] A09、A14 |
| 后台拉取 | `GET /v1/library`，有基线时带 `If-None-Match: <基线远端版本>` | 200 原样字节 + `ETag`；304 + `ETag`；404 `LIBRARY_NOT_FOUND` | 304 时远端等于基线；404 表示云端为空 | [API] A1「读取资料库」「读取时的 If-None-Match」 |
| 后台推送 | `PUT /v1/library`，`Content-Type: application/octet-stream`，`If-Match: <R 的 ETag>` 或 `If-None-Match: *`，请求体为 gzip 字节，不带 `Content-Encoding` | 200 `{ version }` + `ETag`；412 带 `ETag`；412 不带 `ETag`；413；400、415、428 | 200 保存基线；412 带 `ETag` 重新拉取合并；412 不带 `ETag` 按首次关联；413 报资料库过大 | [API] A1「条件写」「写入请求的格式校验」「单个版本的大小上限」 |
| 任何请求出错 | — | 错误体 `{ code, message }`；`x-request-id`；429 `retry-after` | 显示 `code` 与请求 ID；5xx 与网络错误退避重试；429 按 `retry-after`；其他 4xx 不自动重试；401 凭据无效；403 按 `code` 区分 | [API] A2「客户端义务」第 6 条；[USER] A11 ③ |
| 推送前 | 编码后的字节数 | 超过 `maxPayloadBytes` | 不写回、不推送，报资料库过大 | [API] A2「客户端义务」第 5 条 |

## 变更影响

### 受影响区域与接口

- 新增 `src/services/sync/`（内核、引擎、provider）、`src/types/sync.ts`、background 同步模块、IndexedDB 基线存储、同步面板与客户端。
- 修改 `libraryRepository.ts`（新增写回入口与提交回调，原有 `get`、`mutate`、`importBackup` 语义不变）、`types/messaging.ts`、`utils/storage/index.ts`、background 入口、`App.tsx`（入口、状态、切回触发）、`DataTransferDialog.tsx`（抽出下载备份、已连接提示）、`i18n/messages.ts`、`wxt.config.ts`、`tests/preview/runtime.ts`、README、两份现有规范。

### 共享使用方与回归范围

- repository 被 background、预览替身和既有测试共用；`createLibraryRepository` 只新增可选参数，原有测试必须保持通过。
- `ProtocolMap` 新增消息后，`tests/preview/runtime.ts` 必须实现它们，否则预览里的同步面板无法加载。
- manifest 新增 `alarms`（无安装警告）与 `optional_host_permissions`（安装和更新时不提示），已安装用户更新后扩展不会被停用。

### 兼容性与运行关注项

- 本地模型 v1、`tabCoveLibrary` 键和备份格式 v1 不变；同步文档 v1 一经发布只做 ADR 0003 允许的兼容变化。
- service worker 随时可能被回收：所有跨唤醒的状态都持久化（Q-005、Q-007）。
- 公开仓库：测试、文档、预览里的地址和 key 一律用占位符或环境变量（A09 ⑥）。

## 矛盾与问题

| ID | 分类 | 状态 | 证据或冲突 | 重要原因 | 选项与建议 | 决策 |
| --- | --- | --- | --- | --- | --- | --- |
| Q-001 | Blocking | ANSWERED | [USER] ADR 0002 #9 示例要求「甲把 C 合并进 D、乙往 C 里新增 N 时，D 拿到 C 原有的卡片，C 带着 N 复活」；#4、#6 规定位置整体合并、冲突远端胜出。[INFERENCE] 若乙（远端）同时调整了 C 里原有卡片的顺序，位置冲突按远端胜出会把这些卡片留在 C：C 不复活时它们挂在已删除的集合下，C 复活时又违反「容器里只放新增和移入的内容」。同类情况：本机把卡片移出 C 后删除 C、远端在 C 内调序；空间与集合同理 | 不定规则就会产生悬空归属（M 校验失败、同步卡死）或与 ADR 示例相反的结果 | A. 子项在基线里就属于被删除的容器、合并位置却落在这个容器里时，改用删除方的位置（删除方必然把它移到了别处）；B. 删除这些子项；C. 让它们留在复活的容器里。建议 A | [USER] 采纳 A |
| Q-002 | Blocking | ANSWERED | [USER] A06 ④ 只规定同名空间配对后「本机空间的集合排在云端集合之后」。[INFERENCE] 两边各自从空基线生成排序键时，键值会大量重复（都从 `a0` 开始），按「排序键 + id」排序会让本机独有的空间、集合、卡片与云端内容交错；ID 相同的容器（两边导入过同一份备份）里本机独有的子项也会交错；同名空间有多个时配对顺序未定 | 合并保留两边后的顺序是用户可见结果，交错顺序难以预期 | A. 同一层级里本机独有的内容一律排在云端内容之后，保持本机原有的相对顺序（空间排在云端空间之后；配对空间和 ID 相同的集合里，本机独有子项排在云端子项之后）；同名空间按各自顺序第 k 个配第 k 个；B. 只按排序键和 `id` 排。建议 A | [USER] 采纳 A |
| Q-003 | Blocking | ANSWERED | [USER] A07 只规定「暂不同步后可由管理员回滚，或断开重连后选『用本机覆盖云端』」；P1 第 8 步列出的等待首次关联、等待删除确认、需要升级、凭据无效等状态没有规定自动触发是否继续 | 决定这些状态下是否还发请求、是否反复出现同一提示，以及管理员回滚后怎么恢复 | A. 这些状态下自动触发不运行；用户做出选择、点「立即同步」或更新扩展后才重新检查；B. 自动触发继续在后台重新计算，情况解除时自动恢复。建议 A | [USER] 采纳 A |
| Q-004 | Non-blocking | ANSWERED | [CODE] `DataTransferDialog.tsx` 的替换提示只说覆盖本机；[USER] 本机优先，导入结果会在下次同步时推到云端并影响其他设备 | 用户可能没意识到替换会传播；不提示也不会丢数据（删除保护与管理员回滚兜底） | A. 已连接同步时，在导入预览里加一行说明「导入结果会同步到云端和其他设备」；B. 不改。建议 A | [USER] 采纳 A |
| Q-005 | Blocking | DISCOVERED | [USER] P1 3.5「幂等」认为推送成功但响应丢失后「合并结果等于 R，不会重复推送」。[INFERENCE] 本机资料库不保存排序键，下一轮只能对旧基线重新投影；写回后本机顺序已含远端的移动，重新做最长递增子序列时，原本沿用基线键的项可能被判为移动而换新键，造成一次只改键的多余推送 | 第 8 步验收要求「不重复推送」 | 在 IndexedDB 基线记录里加 `pending`（写回之后、推送之前写入的 M）；下一轮拉到的 R 与 `pending` 内容相同时，直接把它提升为新基线 | 采纳：基线记录增加 `pending`，仍是一条记录一次写入，符合 B02 |
| Q-006 | Non-blocking | DISCOVERED | [USER] A09「连接时只为这个源申请可选 host 权限」；[CODE] C3 WXT 开发模式添加的是去掉端口的 `http://localhost/*`；Chrome 扩展匹配模式的文档语法为 `<scheme>://<host><path>`，不含端口，不写端口时匹配该主机的所有端口 | 申请带端口的模式没有文档保证 | 申请 `<scheme>://<hostname>/*`；保存和请求仍使用用户填写的完整源（含端口）。代价：权限覆盖该主机的其他端口 | 采纳；第 9 步真机核对权限弹窗只列出该主机 |
| Q-007 | Blocking | DISCOVERED | [USER] P1 3.8「`mutate` 或 `import` 成功后标记本机有改动」；[CODE] `service.ts:79,94` 保存会话和记住打开方式也经 `repo.mutate` 写库 | 只在消息处理函数里标记会漏掉保存标签页这类最常见的修改 | 在 repository 层增加可选的提交回调，命令（含浏览器操作触发的命令）和导入写入成功后都通知，同步写回不通知 | 采纳 |
| Q-008 | Blocking | DISCOVERED | [USER] A06 ③ 基线丢失按首次关联；[API] A1 已有基线时仍可能得到 404 `LIBRARY_NOT_FOUND`（云端被清空或恢复到更早的备份），推送也可能得到不带 `ETag` 的 412 | 用旧基线对空云端合并会把基线里的内容全部当成远端删除 | 这两种情况都丢弃基线，按首次关联处理（云端为空 → 直接推送） | 采纳 |
| Q-009 | Blocking | DISCOVERED | [USER] P1 第 8 步引擎状态列表与第 10 步截图列表没有「需要重新授权」（A09 ④）、「账号已停用」（A1 403 `ACCOUNT_DISABLED`）、「远端文档不合法」（A08）、「已暂停」（A07 暂不同步） | 界面需要为每个决策规定的状态提供下一步 | 状态集合补齐这四种，各自规定可执行的下一步 | 采纳 |
| Q-010 | Non-blocking | DISCOVERED | [CODE] `validateLibrary` 允许 `spaces` 为空；`repository.read` 只在键不存在时初始化；`App.tsx:223` 有无空间的空状态 | 合并结果删光所有空间时的行为 | 合并结果没有空间是合法结果，照常写回，不自动创建 Personal 空间；删除保护照常计算 | 采纳 |
| Q-011 | Blocking | DISCOVERED | [CODE] `background/index.ts` 的 `result` 只传英文 `message`，页面用 `translateError` 查词典 | 同步失败要显示错误码、请求 ID、重试时间等结构化信息，不能靠英文文案传递 | 同步状态和失败用结构化类型（阶段、失败种类、错误码、请求 ID）跨消息边界，页面按种类选文案 | 采纳 |
| Q-012 | Non-blocking | DISCOVERED | [USER] U4 要求决定排序键自实现还是引入依赖；ADR 0003 #5「改变排序键的生成方案」属于不兼容变化 | 第三方库升级可能悄悄改变键的生成或校验，等于改了格式 | 自行实现 base62 fractional indexing（与公共领域的 fractional-indexing 算法一致），连同校验函数由本仓库测试锁定；不新增依赖 | 采纳 |
| Q-013 | Non-blocking | DISCOVERED | [CODE] 测试在 Node 24.12 下直接导入 `.ts`；Node 没有 IndexedDB，但有 `CompressionStream` 和 `fetch` | 决定哪些模块能在 `node --test` 下测试 | 内核、编解码、引擎、provider（注入 `fetch`）、调度器（注入定时器与 alarms 端口）都在 Node 下测试；IndexedDB 与 Chrome 适配只做薄封装，靠真机验证；新代码只用可擦除的 TS 语法 | 采纳 |
| Q-014 | Documentation defect | DISCOVERED | [USER] P1 3.7 `SyncProvider` 草案的 `push` 冲突结果不区分「有新版本」和「云端没有资料库」，`verify` 不返回 `maxPayloadBytes` | 引擎需要这两项才能遵守 A2「客户端义务」 | 以 design 的接口为准：冲突结果带 `remoteVersion: string \| null`，`verify` 返回 `maxPayloadBytes`；P1 是草案，不回改 | 采纳 |
| Q-015 | Documentation defect | DISCOVERED | [USER] P1 第 7 步「按两种顺序分别合并，最终文档相同」；ADR 0002 #6 冲突时远端胜出 | 有字段冲突时，两种同步顺序的结果本来就不同 | 收敛性定义为：每种顺序下两台设备与云端最终相同；没有字段冲突的修改，两种顺序的结果也相同 | 采纳，写进 `sync-merge` 与 tasks |
| Q-016 | Non-blocking | DISCOVERED | [API] 载荷上限 12 MiB 是压缩后的大小；gzip 可以解压出极大的内容 | 损坏或恶意的远端文档可能耗尽内存 | 解压时累计字节数，超过 64 MiB 视为远端文档不合法 | 采纳 |
| Q-017 | Non-blocking | DISCOVERED | [USER] ADR 0003 #3、#4 要求保留未知字段，信封可以加可选字段；`writtenBy` 是写入者信息 | 需要规定信封里未知字段和 `writtenBy` 的处理 | 信封未知字段与 `data` 未知顶层键一样随基线合并；`writtenBy` 每次由写入者整体重写，比较内容时不参与 | 采纳 |
| Q-018 | Documentation defect | DISCOVERED | [CODE] README 第 23、36、82 行与「当前 74 条测试」 | 文档与新能力不符 | 第 4 组更新 README；测试数量在第 12 步发布时更新 | 采纳 |
| Q-019 | Blocking | ANSWERED | [API] [fractional-indexing v3.4.0](https://github.com/rocicorp/fractional-indexing/blob/v3.4.0/src/index.js#L464-L484) 对 `(null, 'A' + '0'.repeat(25) + '1')` 返回保留的最小整数；[SPEC] 「排序键格式」要求输出合法且小于右界 | 严格照搬会生成随后被本端校验拒绝的键 | 在保留整数后加小数部分 `V` | [USER] 批准 |
| Q-020 | Blocking | ANSWERED | [SPEC] 原规则只重排右邻项；[INFERENCE] 若 N1、N2、N3 三张卡片同键，在 N1 与 N2 之间插入 Z 时，沿用原键的 N3 会排到 Z 之前 | 投影后的顺序与本机顺序不一致 | 按 design 扩展重排区间到右侧下一个更大的键或列表末尾 | [USER] 批准 |
| Q-021 | Blocking | ANSWERED | [SPEC] 同步先写回本机、保存 `pending`，再发送 PUT。413 和 403 `CLIENT_OUTDATED` 可能到 PUT 才返回 | 要保留已完成的写回，或为这两类错误改动同步流程 | 保留已经完成的本机写回，失败后不推进已确认基线。预检失败仍在写入前结束 | [USER] 批准 |

## 决策记录

| 问题 ID | 决策或发现事实 | 来源 | 后果 |
| --- | --- | --- | --- |
| Q-001 | 子项在同步基线里属于某容器、该容器被一侧删除、子项的合并位置仍在这个容器里时，改用删除方的位置；此规则先于复活计算 | [USER] U5 | `sync-merge`「被删除容器里原有子项的位置」；ADR 0002 #9 的合并集合示例在另一侧调序时仍成立 |
| Q-002 | 合并保留两边时，同一层级里本机独有的内容排在云端内容之后并保持本机相对顺序；同名空间按各自顺序依次一对一配对 | [USER] U5 | `sync-merge`「合并保留两边」 |
| Q-003 | 等待首次关联、等待删除确认、已暂停、需要升级、需要重新授权、凭据无效、账号已停用、不可重试的错误这些状态下，自动触发不运行；用户的选择、「立即同步」和扩展更新才重新检查 | [USER] U5 | `remote-sync`「自动触发的适用状态」 |
| Q-004 | 已连接同步时，导入预览增加一行说明导入结果会同步到云端和其他设备 | [USER] U5 | `data-portability`「两种导入方式」MODIFIED |
| Q-005 | 基线记录增加 `pending`；拉到的 R 与 `pending` 内容相同时提升为新基线 | [INFERENCE] 经验证的推导 | design「同步基线记录」；引擎场景测试 |
| Q-006 | 权限匹配模式为 `<scheme>://<hostname>/*` | [CODE] C3；Chrome 匹配模式语法 | design「权限」；第 9 步真机核对 |
| Q-007 | repository 提交回调；同步写回不触发 | [CODE] `service.ts:79,94` | design「repository 写回入口」 |
| Q-008 | 已有基线时得到 404 或不带 `ETag` 的 412，丢弃基线走首次关联 | [USER] A06 ③；[API] A1 | `remote-sync`「基线与云端不一致」 |
| Q-009 | 状态补齐「需要重新授权」「账号已停用」「远端文档不合法」「已暂停」 | [USER] A07、A08、A09；[API] A1 | `remote-sync` 状态与面板 |
| Q-010 | 没有空间的合并结果合法，不自动创建 Personal | [CODE] `validateLibrary`、`read` | `sync-merge` 场景 |
| Q-011 | 同步状态与失败结构化跨消息边界 | [CODE] `result`、`translateError` | design「消息与状态类型」 |
| Q-012 | 自行实现排序键，不新增依赖 | [USER] ADR 0003 #5 | design「排序键」 |
| Q-013 | 测试分层：Node 测试覆盖内核到调度器，IndexedDB 与 Chrome 适配真机验证 | [CODE] `package.json`、Node 24 | design「测试策略」 |
| Q-014 | provider 接口以 design 为准 | [API] A2 | design「端口接口」 |
| Q-015 | 收敛性按每种顺序分别定义 | [USER] ADR 0002 #6 | `sync-merge` 收敛需求；tasks 1.x |
| Q-016 | 解压上限 64 MiB | [INFERENCE] | `sync-document` 校验 |
| Q-017 | 信封未知字段随基线合并；`writtenBy` 整体重写且不参与比较 | [USER] ADR 0003 | `sync-document` |
| Q-018 | README 第 4 组更新 | [CODE] | tasks 4.x |
| Q-019 | 向左插入会得到保留的最小整数时，以该整数加 `V` 作为结果 | [USER] 第 7 步边界确认 | `sync-document`「在最小的非保留整数键左侧插入」 |
| Q-020 | 同键区间内插入时，为插入点右侧连续同键的项重新赋键，其他键沿用 | [USER] 第 7 步边界确认 | `sync-document`「在三个同键项中间插入」 |
| Q-021 | 预检失败时本机、云端及基线都不写入。PUT 返回 413 或 403 `CLIENT_OUTDATED` 时保留已完成的本机写回与 `pending`，只更新失败状态 | [USER] 第 8 步失败语义确认 | `remote-sync`「远端文档需要升级或不合法」「失败处理」与 design「一轮同步」 |

## 就绪检查

- [x] 已接收所有已声明的来源材料。
- [x] 已记录来源格式与逻辑边界。
- [x] 已检查相关视觉材料，或已将其记录为问题。
- [x] 已检查当前行为和相关数据流。
- [x] 每项重要结论均有证据标签。
- [x] 没有 Blocking 问题处于 `OPEN` 状态。
- [x] 用户决策已记录在上方。
- [x] [USER] 2026-11-24 明确批准 proposal、specs、design、tasks（提交 `c679da0`），可以按 tasks 分组实施：第 1 组对应计划第 7 步，第 2 组对应第 8 步，第 3 组对应第 9 步，第 4 组对应第 10 步，第 5 组对应第 11 步；本变更不新增依赖。
