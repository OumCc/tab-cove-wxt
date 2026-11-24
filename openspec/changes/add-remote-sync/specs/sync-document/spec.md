## 审阅摘要

- 能力目标：定义同步文档 v1 的格式，以及它与本地模型 v1 之间的投影和还原，让不同版本、不同设备读写同一份云端文档时不丢内容。
- 用户可观察结果：同步范围内的内容（空间、集合、卡片、顺序、组颜色、行为偏好）在设备间往返后完全一致；界面偏好、`revision`、网站图标不上传；新版扩展写入的未知字段经旧版处理后仍然保留；版本更高或加密的文档让旧版暂停而不是降级。
- 适用边界：信封与 `data` 结构、投影与排序键、还原、内容比较、gzip 编解码、远端文档校验。合并规则见 `sync-merge`；何时校验、校验失败后做什么见 `remote-sync`。
- 验收场景概览：信封字段；同步范围；投影保持顺序与归属；未变项沿用排序键、移动项换键；两键之间总能插入；相邻键相同仍可插入；往返一致；未知字段随基线；只差 `writtenBy` 视为相同；编解码与解压上限；需要升级；各种不合法。

## ADDED Requirements

### Requirement: 同步文档信封

系统 SHALL 把同步文档表示为 JSON 对象，信封字段为：`format` 固定为 `"tab-cove-sync"`；`formatVersion` 固定为 `1`；`enc` 固定为 `"none"`；`data` 承载同步内容；`writtenBy` 为 `{ "deviceId": <本设备 deviceId>, "at": <ISO 8601 UTC 写入时间> }`。信封中这五个字段以外的字段 MUST 视为信封未知字段。

#### Scenario: 生成的信封

- **WHEN** deviceId 为 `dev-1` 的设备在 `2026-11-24T08:00:00.000Z` 生成同步文档
- **THEN** 文档的 `format` 为 `"tab-cove-sync"`，`formatVersion` 为 `1`，`enc` 为 `"none"`
- **AND** `writtenBy` 为 `{ "deviceId": "dev-1", "at": "2026-11-24T08:00:00.000Z" }`

### Requirement: 同步内容与范围

`data` SHALL 包含 `spaces`（元素为 `{ id, name, order }`）、`collections`（元素为 `{ id, spaceId, name, groupColor?, order }`）、`tabs`（元素为 `{ id, collectionId, title, url, order }`）三个数组，以及 `preferences`（`{ saveDisposition, restoreMode }`）。集合没有组颜色时 MUST 省略 `groupColor`。同步内容 MUST NOT 包含 `revision`、`schemaVersion`、界面偏好（主题、明暗、语言、侧栏、收藏布局）和网站图标。

#### Scenario: 同步范围

- **WHEN** 资料库有一个设了蓝色组颜色的集合和一个没有组颜色的集合，行为偏好为 `saveDisposition: "close"`、`restoreMode: "group"`，页面的界面偏好为深色主题
- **THEN** 同步文档里第一个集合有 `"groupColor": "blue"`，第二个集合没有 `groupColor` 字段
- **AND** `preferences` 为 `{ "saveDisposition": "close", "restoreMode": "group" }`
- **AND** 文档中没有 `revision`、`schemaVersion`、主题或其他界面偏好字段

### Requirement: 投影

系统 SHALL 把本机资料库投影为扁平的同步内容：每个集合记录所属空间的 ID，每张卡片记录所属集合的 ID，每个实体带一个排序键。同一父级的子项按「排序键，再按 `id`」排序（均按 JavaScript 字符串比较）后，顺序 MUST 与资料库中的顺序相同。

#### Scenario: 投影保持顺序与归属

- **WHEN** 空间 S 依次有集合 C1、C2，C1 依次有卡片 T1、T2、T3，其中 T1 和 T3 的网址相同
- **THEN** 投影中 C1、C2 的 `spaceId` 都是 S，T1、T2、T3 的 `collectionId` 都是 C1
- **AND** 按排序键和 `id` 排序后，集合为 C1、C2，卡片为 T1、T2、T3，两张网址相同的卡片都在

### Requirement: 排序键的沿用与生成

投影时，系统 SHALL 对每个父级，把它在本机的子项顺序与同步基线里同一父级的子项顺序做最长公共子序列比对：在公共子序列中的项 MUST 沿用基线里的排序键；不在其中的项（新增、从别的父级移入、在父级内移动过）在左右两侧最近的沿用项之间生成新键。没有同步基线时，所有项都生成新键。

#### Scenario: 未改动的项沿用原键

- **WHEN** 同步基线中集合 C 的卡片为 T1、T2、T3，本机没有改动 C
- **THEN** 投影中 T1、T2、T3 的排序键与基线完全相同

#### Scenario: 父级内移动只改被移动项的键

- **WHEN** 同步基线中集合 C 的卡片为 T1、T2、T3、T4，本机把 T4 拖到 T1 前面
- **THEN** 投影中 T1、T2、T3 沿用基线的排序键
- **AND** T4 获得一个小于 T1 排序键的新键

#### Scenario: 移到另一父级的项获得新键

- **WHEN** 本机把卡片 T2 从集合 C 拖到集合 D 的 D1 和 D2 之间
- **THEN** 投影中 T2 的 `collectionId` 为 D，排序键介于 D1 与 D2 的排序键之间
- **AND** C 和 D 中其他卡片的排序键不变

#### Scenario: 没有基线时生成全部新键

- **WHEN** 在没有同步基线的情况下投影资料库
- **THEN** 每个实体都有有效的排序键，同一父级内按排序键排序的结果与资料库顺序相同

### Requirement: 排序键格式

排序键 SHALL 采用 base62 fractional indexing 格式（数字表为 `0-9A-Za-z`，由整数部分和不以 `0` 结尾的小数部分组成），与公共领域的 fractional-indexing 参考算法的有效输出一致；键之间按 JavaScript 字符串比较。对任意两个有效键 a < b，系统 MUST 能生成满足 a < k < b 的有效键 k，也 MUST 能生成小于任一有效键或大于任一有效键的有效键。最小整数（`A` 后接 26 个 `0`）单独作为键时无效；向左插入且参考算法会返回该保留值时，系统 MUST 使用该值加小数部分 `V`。

#### Scenario: 参考输出

- **WHEN** 分别在（无，无）、（`a0`，无）、（`a0`，`a1`）、（无，`a0`）之间生成排序键
- **THEN** 结果依次为 `a0`、`a1`、`a0V`、`Zz`

#### Scenario: 同一位置连续插入

- **WHEN** 在两张相邻卡片之间的同一位置连续插入 1000 张卡片，每次都插在上一次新卡片的左侧
- **THEN** 生成的 1000 个键都有效、互不相同，并且全部介于原来两张卡片的键之间、按插入后的顺序递增

#### Scenario: 不合法的键

- **WHEN** 校验空字符串、以 `0` 结尾的小数部分（如 `a00`）、含 `-` 等非法字符、整数部分长度与头字符不符的键
- **THEN** 这些键都被判为不合法

#### Scenario: 在最小的非保留整数键左侧插入

- **WHEN** 左界为空，右界是 `A` 后接 25 个 `0` 和一个 `1`
- **THEN** 生成的键为 `A` 后接 26 个 `0` 和一个 `V`，校验通过且严格小于右界

### Requirement: 相邻排序键相同时仍可插入

同一父级里两个相邻项的排序键相同（例如两台设备在同一位置并发插入）而本机要在它们之间放入新项时，系统 SHALL 为插入点右侧连续同键的项重新生成排序键，使新项和这些项都落在左侧项与右侧下一个更大的键之间。没有更大的右界时，系统 SHALL 按开放右界生成排序键。其余项 MUST 保持原键。

#### Scenario: 在两个同键项之间插入

- **WHEN** 同步基线中集合 C 依次为 X（键 `a1`）、N1（键 `a1V`）、N2（键 `a1V`）、Y（键 `a2`），其中 N1 的 `id` 小于 N2，本机在 N1 与 N2 之间插入卡片 Z
- **THEN** 投影中 X、N1、Y 沿用原键，Z 与 N2 获得新键
- **AND** 按排序键和 `id` 排序的结果为 X、N1、Z、N2、Y

#### Scenario: 在三个同键项中间插入

- **WHEN** 同步基线中集合 C 依次为 X（键 `a1`）、N1、N2、N3（三者的键均为 `a1V`）、Y（键 `a2`），其中 N1、N2、N3 的 `id` 递增，本机在 N1 与 N2 之间插入 Z
- **THEN** X、N1、Y 沿用原键，Z、N2、N3 依次获得介于 `a1V` 与 `a2` 之间的严格递增新键
- **AND** 按排序键和 `id` 排序的结果为 X、N1、Z、N2、N3、Y

### Requirement: 还原

系统 SHALL 把同步内容还原为本地模型 v1 的空间、集合、卡片和行为偏好：空间按「排序键，再按 `id`」排序，集合按所属空间、卡片按所属集合分组后同样排序；`groupColor` 缺省即没有组颜色。还原结果 MUST NOT 含任何未知字段，并且与写回时的 `revision` 组合后 MUST 通过 `validateLibrary`。

#### Scenario: 投影后再还原

- **WHEN** 把一个含多个空间、空集合、带组颜色和不带组颜色的集合、重复网址卡片、非默认行为偏好的资料库投影后再还原
- **THEN** 还原结果的空间、集合、卡片的 ID、名称、标题、网址、组颜色、顺序和行为偏好都与原资料库完全相同

#### Scenario: 排序键相同按 id 排序

- **WHEN** 同步内容中集合 C 有两张排序键相同的卡片，`id` 分别为 `k2` 和 `k1`
- **THEN** 还原后 `k1` 在 `k2` 前面，每台设备的结果都相同

#### Scenario: 未知字段不进入资料库

- **WHEN** 还原一份卡片带未知字段 `note`、`data` 带未知顶层键 `tags` 的同步内容
- **THEN** 还原出的资料库中没有 `note` 和 `tags`

### Requirement: 未知字段随同步基线携带

投影时，系统 SHALL 为同步基线中已有的每个实体带上基线里该实体的全部未知字段，行为偏好同样处理；`data` 的未知顶层键和信封未知字段也 MUST 取自同步基线。同步基线中没有的实体不带未知字段。本机从不修改未知字段的值。

#### Scenario: 投影带上基线的未知字段

- **WHEN** 同步基线中卡片 T 带未知字段 `note: "x"`，`data` 带未知顶层键 `tags`，信封带未知字段 `hint`，本机把 T 的标题改成「新标题」
- **THEN** 投影中 T 的标题为「新标题」，同时带 `note: "x"`
- **AND** 投影带有与基线相同的 `tags` 和 `hint`

#### Scenario: 新增实体不带未知字段

- **WHEN** 本机新增卡片 N 后投影
- **THEN** 投影中的 N 只有已知字段

### Requirement: 写入者信息与内容比较

系统 SHALL 在每次推送前用本设备的 deviceId 和当前时间整体重写 `writtenBy`，不保留其中的未知字段。比较两份同步文档是否相同时，系统 MUST 比较解码后的内容：实体按 `id` 对应，比较全部已知字段和未知字段、行为偏好、`data` 未知顶层键与信封未知字段；MUST 忽略 `writtenBy`、数组顺序、对象键顺序和编码后的字节。

#### Scenario: 只有写入者不同

- **WHEN** 两份文档内容相同，只有 `writtenBy.deviceId` 和 `writtenBy.at` 不同
- **THEN** 比较结果为相同

#### Scenario: 数组和键的顺序不同

- **WHEN** 两份文档的 `tabs` 数组元素顺序不同，某个未知字段对象的键顺序也不同，其余内容相同
- **THEN** 比较结果为相同

#### Scenario: 只差一个未知字段

- **WHEN** 两份文档只在某张卡片的未知字段 `note` 的值上不同
- **THEN** 比较结果为不同

### Requirement: 编码与解码

系统 SHALL 把同步文档序列化为 UTF-8 编码的 JSON，再用 `CompressionStream('gzip')` 压缩，得到上传的载荷；解码时 MUST 先用 `DecompressionStream('gzip')` 解压，再按 UTF-8 严格解码并解析 JSON。解压失败、解压后的内容超过 64 MiB、不是合法 UTF-8 或不是合法 JSON 时，该载荷 MUST 视为远端文档不合法。

#### Scenario: 编解码往返

- **WHEN** 把一份含中文名称和 emoji 标题的同步文档编码后再解码
- **THEN** 解码结果与原文档的内容比较结果为相同

#### Scenario: 不是 gzip

- **WHEN** 解码一段未经压缩的 JSON 字节
- **THEN** 结果为远端文档不合法

#### Scenario: 解压后过大

- **WHEN** 解码一段压缩后不足 1 MiB、解压后超过 64 MiB 的载荷
- **THEN** 解压在超过上限时停止，结果为远端文档不合法

### Requirement: 远端文档需要升级

系统 SHALL 按 `format`、`formatVersion`、`enc` 的顺序检查解码后的远端文档：`format` 为 `"tab-cove-sync"` 且 `formatVersion` 是大于 1 的整数时，或 `formatVersion` 为 1 且 `enc` 是 `"none"` 以外的字符串时，结果 MUST 为「需要升级」，不再校验 `data`。

#### Scenario: 版本更高

- **WHEN** 远端文档为 `{ "format": "tab-cove-sync", "formatVersion": 2, "data": "任意内容" }`
- **THEN** 结果为需要升级，原因是格式版本

#### Scenario: 未知的加密方式

- **WHEN** 远端文档的 `formatVersion` 为 1，`enc` 为 `"aes-gcm"`
- **THEN** 结果为需要升级，原因是加密方式

### Requirement: 远端文档不合法

除「需要升级」外，系统 SHALL 在以下任一情况下判定远端文档不合法：不是 JSON 对象；`format` 不是 `"tab-cove-sync"`；`formatVersion` 不是整数或小于 1；缺少 `enc` 或 `enc` 不是字符串；`writtenBy` 不是带字符串 `deviceId` 和 `at` 的对象；`data`、三个实体数组或 `preferences` 缺失或类型不对；任一实体的 `id` 不是非空字符串，或在空间、集合、卡片三类实体之间重复；名称或标题去掉首尾空白后为空；`url` 不是首尾无空白的 http 或 https 地址；`groupColor` 存在但不是 Chrome 九种组颜色之一；排序键不合法；集合的 `spaceId` 或卡片的 `collectionId` 指向文档中不存在的空间或集合；`saveDisposition` 不是 `ask`、`keep`、`close` 之一，或 `restoreMode` 不是 `ask`、`tabs`、`group` 之一。校验 MUST 允许信封、`data`、实体和行为偏好中出现未知字段。

#### Scenario: format 不对时不看版本

- **WHEN** 远端文档的 `format` 为 `"tab-cove-backup"`，`formatVersion` 为 2
- **THEN** 结果为不合法，而不是需要升级

#### Scenario: 父级不存在

- **WHEN** 远端文档中某张卡片的 `collectionId` 不对应任何集合
- **THEN** 结果为不合法

#### Scenario: 跨类别重复的 ID

- **WHEN** 远端文档中一个空间和一张卡片使用同一个 `id`
- **THEN** 结果为不合法

#### Scenario: 未知组颜色

- **WHEN** 远端文档中某个集合的 `groupColor` 为 `"teal"`
- **THEN** 结果为不合法

#### Scenario: 缺少 enc

- **WHEN** 远端文档的 `formatVersion` 为 1，没有 `enc` 字段
- **THEN** 结果为不合法

#### Scenario: 未知字段可以通过

- **WHEN** 远端文档在信封、`data`、某个集合和 `preferences` 中各带一个未知字段，其余内容合法
- **THEN** 校验通过，解析结果保留这些未知字段
