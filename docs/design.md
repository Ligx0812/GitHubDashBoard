# GitHub Pulse 技术设计

GitHub Pulse 采用浏览器原生 ES Modules、静态 JSON 与 Node.js 采集脚本构成的轻量架构。浏览器负责筛选、计算和展示；持久化采集由命令行、本地服务或 GitHub Actions 执行。当前没有业务 API 服务、数据库或用户账号系统。

设计以可追溯采样和失败保留为基础：元数据、官方新增历史和本地净增历史分别保存，派生指标计算时校验时间、完整性与可用状态。对应功能编号见[需求说明](requirements.md)。

下一节说明已实现的三组新建工程增星榜和近三年总星榜；其余章节记录底层架构、数据计算、采集与运行行为。

## 新看板设计

### 近期飙升榜

以配置数组 `[{ days: 7, field: 'weekAdded', limit: 30 }, { days: 30, field: 'monthAdded', limit: 30 }]` 驱动两张飙升榜。与新建工程榜的唯一差别是不设创建时间窗口：全部可用工程按同一窗口终点的官方新增 Stars 排名，创建已久但近期爆发的工程由此进入主视野。`selectSurgeProjects(snapshot, { field, limit, category, query, windowEnd })` 复用共同日界 `growthWindowEnd`，日界不一致或历史缺失的工程计入待补。

加速度由 `summarizeStarActivity` 额外汇总的上一个完整周（`prevWeekAdded`）计算：本周新增 ≥ 上周 3 倍且本周 ≥ 20 颗标记 `accelerating`；上周为零且本周达标视为新爆发，`accelerationRatio` 保持 `null` 而非无穷大；上周历史缺失两者皆为未知。页面在仓库行展示 🚀 标记与倍数。

### 新增工程增星榜

以配置数组统一驱动三组排行：`[{ days: 3, limit: 10 }, { days: 7, limit: 10 }, { days: 30, limit: 30 }]`。用 GitHub `createdAt` 判定新建，而不是注册时间或首次采集时间。先确定共同的完整统计日窗口，再筛选该窗口内创建的仓库，最后按对应窗口的新增 Stars 排序。

每张榜使用一致的窗口终点 B，创建资格为 `B − days × DAY <= createdAt < B`。增长取同一窗口完整日计数之和；缺少历史时为 `null`，不能用总 Stars 或本地净增代替。具有核验创建时刻且完整结束于创建前的统计日仍可确定为零。窗口起止时间、覆盖数和待补数随榜单返回，供页面披露。不同日界的记录不混排。

`summarizeStarActivity` 增加 `threeDayAdded`，保留 `weekAdded` 和 `monthAdded`；`assembleSnapshot` 返回三个新建工程榜及各自覆盖状态。统一由 `selectNewProjectGrowth(snapshot, { days, limit, category, query, windowEnd })` 处理公开性、创建窗口、搜索、领域、历史完整性及排序，避免页面与数据层维护两套资格规则。

默认窗口终点由当前有效历史确定；记录终点不匹配的仓库单列待补，不能悄悄将其算进覆盖分母之外。各榜按新增 Stars 降序、总 Stars 降序、仓库全名字典序排序。数据足够时分别取 10、10、30 项，不足时按实际数量展示。同一工程允许在不同周期重复入榜。

`app.js` 与 `index.html` 将旧周月全量榜及近期新建总星榜合并为三个新建工程增星区域。仓库行展示创建日期、窗口新增、总 Stars 与采样时间。页面已移除趋势图与辅助净增切换，指标与主榜固定使用官方新增口径。

### 近三年总星榜

收录范围限定为创建时间在滚动三年窗口内（`SCOPE_YEARS = 3`，窗口起点为当前 UTC 日期减三年）。以当前 UTC 年 Y 生成 `[Y, Y−1, Y−2, Y−3]` 四组（最旧一年只含窗口内月份），对每组独立调用创建年份筛选与 `stars` 降序排序，限制 30 项。2026 年 10 月对应 2026 至 2023 年，跨年重算年份数组。当前年显示截至最近采样的数据，往年仍按当前累计 Stars 排名。

年度数据结构为 `yearlyTop30: [{ year, projects, coverage }]`。每年默认全领域 Top30，领域或搜索变化后从该年全部匹配工程重新排名。未知创建时间或总 Stars 不入榜。年份按钮采用与榜单周期按钮相同的交互，按年份从新到旧排列，默认选中当前 UTC 年。页面一次只渲染所选年份的榜单。切换菜单、搜索、筛选领域或在页面内刷新数据时，只要所选年份仍可用，就保留选择。

### 候选采集调整

近 3 天必须有独立发现查询，不能只从 7 天总星前 100 项中再截取，否则可能遗漏三日新建候选。近期发现使用独立的 3、7、30 天查询，额外覆盖一天以容纳日界差异，并补充滚动三年窗口内的年度创建区间查询（起点年为窗口起点日期起算）。年度查询上下界必须限定到对应年份，当前年不得接受未来创建时间。

除创建窗口外另有三个"活跃飙升"发现通道：按星数分层（50–500、500–5000、5000+）查询最近一周有推送的公开仓库，仍按总 Stars 排序取前 100。创建已久、上周才爆发的工程不必等总星数进入年度前 100 才会被发现。发现阶段结束后，剩余请求预算在同一轮内对新候选试探官方历史，确认增长的工程当轮即具备入榜资格。

浏览器单次四组查询：三个近期窗口加一个年度，成功批次后推进年度游标，四轮覆盖四个年度；分层活跃通道只由持久化采集执行，不占浏览器限额。CLI 执行十组发现，按查询最近完成时刻优先继续未完成组，并遵守总请求、分页及响应头限额。查询覆盖记录包含 ID、年份或天数、分页、截断及完成时刻；无最低星数门槛。

Search 按总 Stars 返回的是发现候选，不是增星排序结果；候选取得官方历史后才参加增星榜。搜索分页造成的截断必须披露，近期和年度发现不设最低 Stars 门槛。不得把样本榜宣称为全站 Top。

### 实现与验收范围

1. 扩展三日官方历史汇总与三个创建窗口的统一筛选，验证缺测、创建前零值、窗口边界及共同日界。
2. 增加三年滚动窗口的年度分组和每年 Top30，验证跨年、领域筛选及累计 Stars 排序。
3. 调整近期与年度发现队列，验证独立三日查询、年度边界、分页、预算和续跑。
4. 更新页面三组增星榜、年度总星榜的年份切换及口径说明，同步根目录运行说明与帮助页，完成真实浏览器验收。

测试覆盖“旧工程本期增星更高仍不入新建榜”“三榜条数为 10、10、30”“新建时间与增长窗口一致”“每年 Top30 独立排序”“跨年自动滚动四组”“超龄工程随滚动窗口自动裁剪”等场景。页面同步显示窗口和待补数量，实际接口权限与远端部署链路需在对应环境验收。

## 系统结构

```mermaid
flowchart LR
    GH[GitHub REST API] --> COL[Node.js 采集器]
    LOCAL[本地服务定时触发] --> COL
    ACTIONS[GitHub Actions] --> COL
    COL --> SNAP[元数据快照]
    COL --> NET[UTC Stars 历史]
    COL --> ADD[官方新增历史]
    SNAP --> DATA[浏览器数据模块]
    NET --> DATA
    ADD --> DATA
    GH --> DATA
    DATA --> APP[筛选与页面渲染]
    DOC[公开 README] --> SUM[按需生成与榜单更新后补齐中文摘要]
    DOC --> RULE[本地规则补分类]
    RULE -->|依据不足| REVIEW[可选的 DeepSeek 分类复核]
    RULE --> DATA
    REVIEW --> DATA
    SUM --> APP
    SUM -->|正文提取后按需翻译| TRANS
    USER[用户显式翻译] --> TRANS[Google / MyMemory]
    TRANS --> APP
```

浏览器取得的元数据只合并到当前页面内存，官方历史另外缓存于浏览器 `localStorage`。这些结果不会自动写回工程 JSON 或 Git。静态部署需要另行发布采集器生成或 Actions artifact 中的数据。工程摘要会按需自动翻译提取的原句。简介补译与详情中的摘录翻译由用户点击触发，采集器按配置批量翻译仓库简介。

### 模块分工

| 模块 | 主要职责 | 对应需求 |
| --- | --- | --- |
| `index.html`、`styles.css` | 页面结构、主题、响应式布局与可访问标签 | FR01 至 FR14 |
| `app.js` | 页面状态、数据刷新、样本合并、筛选、榜单、交互及错误说明 | FR01 至 FR14、FR16 |
| `src/data/classification.js` | 定义领域、分类版本和本地加权规则，计算主分类与辅助标签 | FR02、FR07 |
| `src/data/github-data.js` | 复用分类模块，负责 API 字段映射、数据标准化、评分、聚合、搜索采样和翻译 | FR02、FR03、FR07 至 FR13 |
| `src/data/history.js` | 精确 UTC 日期基线的净增与逐日趋势 | FR05、FR06 |
| `src/data/star-activity.js` | 官方历史校验、统计窗口、缓存合并、分批刷新与限额回退 | FR05、FR06、FR15 |
| `scripts/sync-github-data.mjs` | 历史优先采集、元数据更新、新项目发现、续跑、文件发布、SQLite 主存储双写与数据清单刷新 | FR15 |
| `scripts/serve.mjs` | 本地静态文件白名单、目录与榜单接口、摘要接口和后台采集触发 | FR01、FR12、FR15、NFR03 |
| `scripts/readme-service.mjs`、`scripts/deepseek-summary.mjs` | 读取公开 README、校验 DeepSeek 返回的摘要和分类、管理共享日额度 | FR07、FR12、FR13、NFR03 |
| `scripts/backfill-readme-categories.mjs`、`scripts/category-review.mjs`、`scripts/category-runs.mjs` | 本地规则补分类、用摘要预留后的余量复核、记录进度及历史 | FR07、FR16 |
| `scripts/summary-priority.mjs`、`scripts/summary-backfill.mjs` | 监听榜单目录发布，按未筛选看板确定重点工程和补齐顺序 | FR12、FR13 |
| `scripts/summary-status.mjs`、`scripts/summary-coverage.mjs`、`src/data/collection-monitor.js` | 统计重点板块和全目录摘要覆盖，按缺口预留名额，展示当日用量和进度 | FR12、FR16 |
| `scripts/summary-runs.mjs` | 保存自动补齐结果及本轮重点工程名单，比较相邻两轮的新增入榜数 | FR16 |
| `src/data/readme-summary.js`、`src/data/project-summary.js` | 提取用途、功能和场景，按需翻译非中文短句 | FR12、FR13、NFR03 |
| `scripts/prune-run-logs.mjs` | 运行日志与覆盖日志备份的保留策略 | FR15 |
| `src/data/pulse-store.mjs` | 三个 JSON 数据集与 SQLite 主存储之间的导入、导出、逐字节校验，以及采集器使用的按数据集事务写入（`saveSnapshot`/`saveHistory`/`saveActivity`）与 `loadDatasets` | FR15 |
| `scripts/pulse-store.mjs` | `import` / `export` / `verify` / `mirror` / `stats` 命令入口 | FR15 |
| `scripts/manifest.mjs` | 数据清单（三个 JSON 的字节数与 sha256）的生成、写入与逐文件核对；`npm run manifest` 入口 | FR15 |
| `src/data/precompute.mjs` | 复用浏览器装配函数的首屏预计算（榜单、指标、分类、业务观察）、目录文件与按页面顺序切块的静态目录索引/块 | FR01、FR05、FR09、FR17 |
| `scripts/precompute.mjs` | `npm run precompute` 命令入口（`--dry-run` 只计算） | FR15 |
| `scripts/browser-check.mjs` | 零依赖真实浏览器验收（预计算首屏、服务端精简、静态分块精简、回退；默认自动选择空闲端口，CI 下补充无沙箱参数） | FR01、FR05 |
| `scripts/ci-fixtures.mjs` | CI 干净检出上的确定性 fixture 数据集（8 个样例工程、本地历史、官方周历史），并调用真实预计算生成 `precomputed.json` / `directory.json` / `directory/index.json` + `chunk-xxx.json`；拒绝覆盖超过 1 MB 的真实快照 | FR15、NFR03 |
| `scripts/status.mjs` | 运行状态汇总与 `src/data/status.json` | FR15、FR16 |
| `scripts/serve.mjs` 的 `/api/directory` | 工程目录与每日更新分别分页。进入“每日更新”（`#activity`）后按需请求 `/api/directory?sort=recent&date=YYYY-MM-DD`，支持关键词和领域筛选。旧版请求省略 `date` 时仍查询近 24 小时。静态服务按固定命名白名单提供 `src/data/directory/index.json` 与 `chunk-xxx.json` | FR04、FR11 |
| `start-dashboard.cmd`、`scripts/start-dashboard.ps1` | Windows 后台启动、服务复用与浏览器打开 | FR15 |
| `.github/workflows/sync-data.yml` | 定时采集、artifact 保存及数据提交 | FR15 |
| `.github/workflows/e2e.yml` | 干净检出上的确定性 fixture + 真实无头 Chrome 端到端验收（ubuntu-latest） | FR01、FR05、NFR03 |
| `help.html` | 数据范围与使用说明 | FR16 |

## 数据模型

### 元数据快照

`github-snapshot.json` 保存仓库注册集合和采集状态。核心结构为 `schemaVersion`、`source`、`fetchedAt`、`projects`、`coverage`、`sync`、`rateLimits`、`warning` 和 `warnings`。浏览器加载后用 `assembleSnapshot` 生成派生字段与展示统计，不依赖旧文件内的增长值。

| 仓库字段 | 类型与含义 |
| --- | --- |
| `id`、`fullName` | `owner/repo` 格式字符串，随仓库改名更新；`repositoryAliases` 保存有身份依据的旧名称以迁移历史 |
| `githubId` | GitHub 稳定数值 ID，浏览器与采集器均优先用它去重；缺少 ID 且没有身份冲突时才回退到小写全名 |
| `name`、`description`、`topics`、`language` | 原始描述和分类输入；topics 为字符串数组，语言可为空 |
| `stars`、`forks`、`openIssues`、`contributors` | 非负安全整数或 `null`；当前接口不提供贡献者计数 |
| `license` | SPDX 字符串或 `null`；`NOASSERTION` 等标识按未知处理 |
| `createdAt`、`pushedAt`、`updatedAt` | 可解析的 GitHub 时间字符串或 `null`，各自保留语义 |
| `fetchedAt`、`sampleDate` | 最近成功采样时刻及 UTC 日期；精确采样时刻是有效观察记录的必要条件 |
| `availability` | `available`、`unavailable` 或 `unverified` |
| `lastAttemptAt`、`nextRetryAt`、`lastError` | 最近尝试、下次可重试时刻和错误；失败不覆盖成功采样时刻 |
| `source`、`metadataSource`、`provenance` | 来源标识，供追溯使用 |
| `archived`、`disabled` | 采集器保留的状态；当前不作为所有榜单的统一排除条件 |

派生字段包括 `category`、`categoryTags`、`categoryVersion`、`categorySource`、`licenseRisk`、`todayStars`、`weekStars`、`monthStars`、`weekAdded`、`monthAdded`、`addedDays`、`activityWindowEnd`、`activityFetchedAt`、`opportunityScore` 等。展示层必须保留 `null` 与真实 `0` 的区别。

### 本地 Stars 历史

`star-history.json` 按仓库全名和 UTC 日期保存当日最后成功的 Stars 样本：

```json
{
  "example/project": {
    "2026-10-03": 100,
    "2026-10-10": 110
  }
}
```

以上为结构示例，不代表真实仓库数据。同日仅更新当日值，前日记录不被覆盖。`recordDailySample` 清理过期和无效记录，保留约 45 天窗口。日期键没有精确采样时刻，因而只能支持每日采样差，不能重建精确的小时窗口。

`legacy-history.json` 保存缺乏完整采集证据的旧历史，不参与当前计算，也不在本地静态服务白名单内。

### 官方新增历史

`star-activity.json` 和浏览器缓存使用相同结构：

```text
schemaVersion: 1
repositories:
  owner/repo:
    source: github-star-history
    fetchedAt: ISO 时间
    weeks: [{ week: Unix 秒, total: 整数, days: 七个整数 }]
status:
  attemptedAt, updated, requests, failures, authenticated, retryAfter, message
```

校验要求包括非空周数组、合法周时间戳、每周恰有七个非负整数、日计数之和等于周总量、周时间戳不重复且不重叠。缓存合并优先保留较新成功记录。原始周数据用于重新计算当前窗口，不只保存汇总结果。

### SQLite 主存储（可选）

`src/data/pulse-store.mjs` 把上述三个 JSON 数据集映射到 SQLite 文件 `src/data/pulse.db`（Node 22.13+ 内置 `node:sqlite`）。启用 `GITHUB_PULSE_STORE=sqlite` 时它是采集器的主工作存储；JSON 仍是浏览器、静态服务与 Actions artifact 的唯一交换格式：

- 导入、导出都保留原始的对象键顺序与数组顺序，重建结果与 JSON **逐字节相同**（缩进、换行、数字与转义全部一致），由 `verify` 命令和测试保证。
- 采集器每轮只打开一次连接：数据库非空时用 `loadDatasets()` 直接载入快照、本地历史与官方历史；空库（或内容不完整、不可解析）时读 JSON 并用 `saveSnapshot`/`saveHistory`/`saveActivity` 冷启动导入一次。
- 每个原有写盘点双写：先原子替换 JSON，再按数据集在一个事务里“删除该数据集的行 + 重新插入”，其他两个数据集保持不变；任一写入失败只告警一次并在本轮剩余时间退回 JSON 模式，不阻塞采集、不推进失败样本。
- 轮次结束只逐字节核对数据库与 JSON，不再用 JSON 重新导入数据库，避免旧 JSON 覆盖更新的数据库数据。打开失败同样降级为纯 JSON 模式。
- 本地历史补齐（`sync:fill` 与十三轮协调器）在启用时也写官方历史数据集，避免同一轮随后的元数据采集从数据库读回旧历史并覆盖刚补齐的 JSON。
- README 规则分类和模型复核写回时，在采集锁内用 `loadSnapshot()` 单独读取主库快照，即使星史尚未初始化也保留已有工程。连接可用时，只有主库尚无快照才从 JSON 读取。分类只保存快照，再用已提交的内容刷新 JSON 和清单。主库快照损坏或写入失败时中止本次写回。
- 数据库是本地副本并已 gitignore，随时可删除；删除后由 JSON 重建，或反过来用 `export` 从数据库还原 JSON。`npm run store import|export|verify|stats` 保留手动回填、还原与校验入口。

### 数据清单

`src/data/data-manifest.json` 是三个 JSON 数据集的字节级清单（已 gitignore）：

```json
{ "schemaVersion": 1, "generatedAt": "…", "files": [
  { "name": "github-snapshot.json", "bytes": 123, "sha256": "…" },
  { "name": "star-history.json", "bytes": 456, "sha256": "…" },
  { "name": "star-activity.json", "bytes": 789, "sha256": "…" }
] }
```

- 固定按快照 → 本地历史 → 官方历史的顺序输出，摘要用 `node:crypto` 的 sha256，避免依赖外部工具。
- 采集器在每轮完成的非 dry 运行结束时自动刷新清单（best effort），保证 artifact 中的清单描述的就是本轮实际写出的文件；`npm run manifest` 只打印，`--write` 写入，`--include-derived` 可把已存在的 `precomputed.json`/`directory.json` 一并纳入（采集器不使用，因为 CI 在采集之后才重建预计算）。
- `scripts/validate-data-artifact.mjs` 在清单存在时逐文件核对大小与 sha256，并强制清单覆盖三个数据集；不一致时输出文件名与期望/实际摘要并失败。清单缺失时保持旧 artifact 的结构校验行为。

### 首屏预计算与分级精简加载

`src/data/precompute.mjs` 复用浏览器同一份 `assembleSnapshot` 与选择函数，把装配结果裁剪为页面实际读取的字段，输出 `src/data/precomputed.json`：指标、分类计数、7/30 日飙升榜、3/7/30 日新建榜、近三年年度榜、商机 Top10 与两个业务观察面板；同时输出 `directory.json`（全部可用工程 + `weekAdded`/`activityWindowEnd` 等派生字段），以及静态分块模式使用的目录索引与块。要点：

- 同一份装配函数保证预计算与页面现算结果一致；测试逐项对比榜单、指标、分类、业务计数与裁剪后的字段值。
- 常规任务与覆盖守护都从采集器发布的三份 JSON 生成榜单。手动预计算的 `auto` 模式按榜单的身份匹配、排除规则和收录范围装配候选数据。两套数据均可读时，优先选择有效增星窗口更新的一套，截止时间相同时依次比较该窗口的实际采样时间、仓库快照时间，完全相同则使用 SQLite。预计算只读数据库，不混合不同来源的快照和历史。
- `metrics.weekKnown` 统计周榜可排名数。`metrics.historyCompleteCount` 只统计最新共同窗口中 7 日和 30 日增星都已知的工程，供缺少调度状态时计算采集进度。旧版快照须有相同截止日和样本数的月榜覆盖才能推算，否则显示进度未知。
- 状态检查会对照最近一轮采集的榜单覆盖记录。当期飙升榜已有可排名工程时，首屏或目录的统计截止时间缺失、落后都会报告异常。首次部署还没有可用历史时允许空窗口。
- 目录块按页面的 `directoryProjects` 顺序切分：仅当 `activityWindowEnd === windowEnd` 且 `weekAdded` 有限时按该周新增降序，其余按总 Stars 降序，最后按 `fullName` 升序；`windowEnd` 与 `precomputed.json` 使用同一个共同截止日。每块 800 个工程，`directory/index.json` 记录 `{schemaVersion, generatedAt, windowEnd, total, chunkSize, projectFields, chunks:[{path, count, first, last}]}`，块文件是目录工程数组，字段与 `directory.json` 完全一致。工程变少导致旧块多余时，预计算会删除索引不再引用的 `chunk-xxx.json`；`--dry-run` 只计算与报告，不写也不删文件。
- 页面启动时优先读取 `precomputed.json` 渲染首屏，然后按可用性回退：本地 API 可用时进入服务端精简模式（`/api/boards` + `/api/directory`）；纯静态部署进入静态分块精简模式（static-lite，只取索引 + 第 1 页所需块，翻页只补目标页跨越的块，首屏后以低并发后台补齐其余块供搜索/领域筛选使用；当前页筛选在已加载的全部分块上按页面原有判据过滤）；索引/块缺失、过期、损坏时回退目录文件精简模式（加载 `directory.json`）；仍失败才回退 45 MB 全量 JSON。手动“刷新数据”始终进入完整模式。静态分块模式的筛选只作用于目录，榜单、业务面板与指标保持全局预计算视图，`#dataStatus` 会说明这一点。
- 本地静态服务按白名单提供 `src/data/precomputed.json`、`src/data/directory.json` 与 `src/data/directory/index.json`、`chunk-xxx.json`；未生成时返回 404，页面按上述顺序回退，不受影响。
- 服务端精简模式收到发布通知后，只有首屏、目录和榜单的 `generatedAt` 一致且达到通知版本时才整组刷新。暂时缺失或跨版本时先保留当前页面，1 秒后重试一次，仍失败则等待下一轮监控刷新。切换筛选条件或翻页会使旧请求和重试失效。
- 真实样本上 `precomputed.json` 约 552 KB、`directory.json` 约 16.7 MB（11401 个工程），按 800 一块后首屏只需约 1.2 MB 的第一块；生成约 2.5 秒。页面只使用新鲜度合格的预计算与目录索引（生成不超过 6 小时、统计日界不超过 2 天），过期时跳过并等待全量数据；本机十三轮任务在采集结束自动重建。
- 真实浏览器验收用 `npm run browser:check`（无头 Chrome + CDP，零依赖）：除预计算首屏、服务端精简与回退外，还会屏蔽 `/api/*` 进入 static-lite，断言模式、目录行数（取自索引 `total`）以及没有请求 `directory.json`/`github-snapshot.json`；本地尚未生成索引时该场景在报告中标为跳过。`.github/workflows/e2e.yml` 在 ubuntu-latest 的干净检出上先用 `node scripts/ci-fixtures.mjs` 生成确定性 fixture 数据与真实预计算产物（含索引与块），再运行同一验收并上传 `.scratch/browser-check` 的报告与截图。fixture 生成器只面向 CI：既有快照超过 1 MB 时必须显式 `--force`，`--root <目录>` 可写入临时副本。

## 核心计算设计

### 分类与可用性

标准化过程检查仓库全名、计数和时间格式。没有可追溯 `fetchedAt` 的旧记录进入 `unverified`；显式不可用记录保持 `unavailable`；可用且具备成功采样时刻的记录进入 `available`。

分类 V3（`CATEGORY_VERSION = 3`）由 `src/data/classification.js` 在本地计算。`src/data/github-data.js` 复用同一套规则，供采集、浏览器实时装配和预计算使用。分类器去除仓库全名中的所有者前缀，按驼峰和连接符拆分工程名，再结合 GitHub 主题（`topics`）和原始简介（`description`）加权判断。明确描述用途的短语优先，通用技术词降权。编程语言只提供辅助信息，单独出现的 Swift 或 Kotlin 不足以判定为移动开发。

V3 保留 AI & 机器学习、开发者工具、Web & 前端、基础设施、数据与分析、移动开发、安全、效率工具、创意与设计、知识与学习，新增游戏与模组（`gaming`）、系统与硬件（`systems`）、影音与媒体（`media`）和金融与交易（`finance`）。证据不足时保留“未分类”（`uncategorized`）。

快照通过 `category`、`categoryTags` 和 `categoryVersion` 保存分类结果与版本。标准化时优先采用有效的人工覆盖 `categoryOverride`，仅复用版本一致的自动分类。旧版本或缺少版本的记录按当前规则重算。每个工程只按主分类参与领域计数和筛选，最多 3 个辅助标签用于详情展示和关键词搜索。

`scripts/backfill-readme-categories.mjs` 在真实采集结束后、预计算前单独持有采集锁，只为元数据分类仍为空的已核验工程追加 `readmeCategory`。`scripts/classify-readme.mjs` 复用摘要提取器过滤代码、徽章、安装步骤和导航，再按用途、标题、功能和场景判断。快照记录判定、身份、推送版本和下次复查时间，省略 README 原文。明确的元数据分类始终优先，重复装配不会将 README 判定固化为元数据规则。成功的依据随精简目录发布，失败状态留在采集快照内。更新后同步主库存储与数据清单，单个文档失败不阻塞发布。

`scripts/category-review.mjs` 只复核无人工覆盖、元数据未分类、README 规则判为 `unclear` 且尚未完成模型复核的可用工程。模型需给出有效类别、至少 0.85 的置信度和一段可在所读 README 中逐字核对的用途证据，否则保留未分类。缓存按仓库身份、分类版本和所读正文前 12,000 个字符校验，命中时复用分类或未定结果。 规则采集和模型复核只允许匿名访问 GitHub，首选文档接口使用匿名额度，保留最后 5 次。复核仅复用带匿名来源标识且仓库身份和推送版本一致的正文缓存。

复核通过独立的 `.category-review.lock` 防止并发。网络请求结束后才获取采集锁，重读快照并核对仓库身份、推送时间和复核条件，再写入匹配的结果并刷新目录。模型处理期间采集可继续运行。

`scripts/category-runs.mjs` 分开保存进度与历史。概览每 30 秒读取 `/api/collection-status` 的 `classification`。覆盖率以已发布目录为分母，`coverage.byReadme` 统计依据 README 分类的工程，`modelPending` 统计未分类中待复核的工程，含暂时失败待重试项。`active`、`lastBackfill` 和历史记录通过 `engine` 区分 `deepseek` 与 `rules`，旧记录默认规则。模型复核的“处理失败”汇总文档读取、模型和保存错误，明细单列原因。

`src/data/readme-category-runs.json` 仅保留最近 10 次实际处理过工程的记录。展开历史时，`src/data/category-history.js` 请求 `/api/category-history`，之后按最新记录时间判断是否重载。明细按结果分组，支持组内搜索，返回仓库全名、分类或预设的中文原因及已知的最早复查时间。“历史补录”依据已保存的分类结果和读取状态还原，时间取该批最后一次分类检查时间。

业务观察独立于技术分类：`src/data/business-verticals.js` 以 `BUSINESS_VERSION = 4` 维护两个业务赛道（电商与零售、直播电商）及各自关键词规则。电商识别按 topics（强/弱）、描述原文与中文译文（取较高分）、仓库名称（词边界）加权，达到 5 分才命中；单次笼统的“e-commerce”提及、插件市场、应用商店、推荐系统名称片段、方法论/课程类内容不构成业务标签。直播电商要求明确的直播业务短语，或“直播行为 + 平台直播”连写；泛直播话题、平台名、OBS/IPTV 类基础设施不单独计分，3D 打印等直播噱头另设负分。两个赛道分别展示 `availability=available`、创建时间位于近三年 UTC 滚动窗口、`pushedAt` 位于近两年维护窗口且命中对应 `businessTags` 的工程，各自按共同截止日的 7 日官方新增排序；窗口起点与覆盖面在面板中明示，不声称是 GitHub 全站清单。`src/data/business-seeds.js` 只保存少量精确种子与人工白名单：种子用于补采当前快照遗漏的明确仓库，白名单只对指定 `fullName` 追加标签，不扩散为泛化规则。标准化结果写入 `businessTags`、`businessLabels` 与 `businessVersion`，旧版本或缺失版本在装配时重算。

### 官方统计窗口与本地净增

官方窗口以接口周时间戳为锚点，截止时刻为 `min(anchor + 7 × DAY, anchor + floor((min(now, fetchedAt) - anchor) / DAY) × DAY)`。这允许周日继续读取刚结束的一周，也保证缓存中的未结束日与占位零不计入。截止时刻距今七天以上则失效；其余缓存明示实际截止时间。`growthWindowEnd` 优先最近的完整日期，并在同一天内采用多数记录的日界。采样概览只汇总该截止时刻下的增星记录。历史请求保留新建与已有工程两条交错队列，新建队列优先覆盖近三日已结束统计日的创建候选，避免三日榜被月内热门工程饿死。

本地净增公式为 `当前 Stars − 精确 N 个 UTC 日期前的 Stars`，N 为 1、7、30。只有当前端点属于当前 UTC 日且没有未来时间，才启用净增计算；不存在精确基线时返回 `null`。本地趋势直接比较历史文件中的相邻 UTC 日期值。

官方趋势选择一周完整历史中最新的窗口结束时刻，只合并与之相同的工程。本地趋势对每个日期分别累计有效仓库的差值，并输出该点覆盖数。

### 排序与页面状态

单页看板按地址片段切换视图，左侧导航标记当前视图，主区域一次只显示一个视图。`/` 与 `#surging` 默认显示飙升榜。`#rankings`、`#directory`、`#business`、`#livecommerce` 分别显示新建工程榜、工程目录、电商与零售和直播电商。

导航“扩展”依次提供数据概览（`#overview`）、年度总星榜（`#yearly`）、商机研究（`#opportunity`）和每日更新（`#activity`）四个独立视图。旧链接 `#more` 跳转到 `#yearly`。数据概览展示数据来源与统计口径、采样概览、增星采集、DeepSeek 额度、工程分类和中文摘要覆盖。`#categoryHistory` 和 `#summaryHistory` 直接进入概览，分别展开分类和中文摘要的补齐历史。

页面状态包括领域、关键词、目录页码、飙升榜与新建榜的周期 Tab 和展开状态、活动显示条数、工程详情、年度总星榜所选年份、年度发现游标、加载标记和错误。可选年份由当前 UTC 年自动生成。`projects()` 从可用仓库中筛选，`renderRankings()` 再计算 Top N，避免先截断全局榜单后漏掉分类项目。

飙升榜和新建工程榜先算完整 Top10/Top30，再默认显示前 5 名；展开状态在刷新时保留，切换周期或筛选时重置。目录仅比较共同截止时刻的周新增，旧缓存与未知增长放在后面按总 Stars 排序，旧缓存标出实际截止时间；每页 15 项，名次保持全局连续，筛选变化回到第一页。列表均使用整页滚动。手机端采样概览默认收起，点击可展开。文字分类使用主题正文色，分类色仅用于圆点。

关键指标、活动和榜单使用当前筛选集合；增长汇总限定共同截止时刻。研究评分增速项始终读取官方 `weekAdded`。

“每日更新”按北京时间 00:00 划分自然日，可选今天及前六天，默认今天。每次只显示一天，按仓库保留快照中该日最新的 `pushedAt`，再按推送时间倒序排列。同一仓库可在不同日期出现。采集快照可能漏记两次采样之间的推送，空列表只表示没有观测到匹配记录。采样概览的“近 24 小时”指标仍用滚动窗口，采集优先级不变。

### 研究评分

`scoreOpportunity` 是代码定义的启发式参考分，要求 Stars、Forks、官方一周新增（`weekAdded`）、有效最近推送时间和可识别许可证。缺少任一输入或推送时间在未来时返回 `null`。

令 `S = max(1, stars)`，`F = max(1, forks)`，`D` 为距最近推送的天数，评分为下列因素求和后四舍五入：

| 因素 | 实现公式 | 最高分 |
| --- | --- | ---: |
| 增速 | `clamp(weekAdded / S × 570, 0, 40)` | 40 |
| Fork 比例 | `max(0, 15 − abs(log2((S / F) / 8)) × 7.5)` | 15 |
| 采用度 | `min(25, log10(S) × 5)` | 25 |
| 活跃度 | `max(0, 10 − D)` | 10 |
| 许可证规则 | 实现中的 permissive 为 10、copyleft 为 6、risky 为 2，unknown 不评分 | 10 |

这些许可证类别是实现中的标识规则，不替代许可证条款判断。评分上限为 100，名称、权重及说明的后续调整属于产品需求。

## 浏览器加载与刷新流程

1. 读取主题、会话 Token 和官方历史缓存；旧版持久化 Token 迁入会话后删除。
2. 加载保存的元数据、本地历史和官方历史。官方历史文件单独失败时使用空历史状态，继续展示其他数据。
3. 标准化仓库并计算派生指标，渲染保存快照；随后自动执行一轮刷新。
4. 刷新先重新读取持久化数据，再顺序执行四组 GitHub Search 查询。浏览器每组一页，每页 100 条，以总 Stars 降序。
5. 搜索全部成功后，通过共享的 `repository-state.js` 按稳定 ID 归一并迁移两类历史。可用记录比较 `fetchedAt`，不可用记录比较 `lastAttemptAt`；原文相同保留译文，人工分类保留。同名不同 ID 不串接注解或历史。每次组装快照都过滤超出三年范围的工程。
6. 搜索失败、返回 `incomplete_results` 或格式无效时，保留此前可用展示并提示错误。
7. 即使元数据刷新失败，只要已有仓库集合，仍尝试分批刷新官方历史；每条成功结果立即重算页面，批次结束缓存至浏览器本地存储。
8. 解除刷新按钮禁用，展示最终错误与覆盖状态。

保存快照与 Search 请求共享 35 秒取消计时。后续官方历史刷新使用单请求 15 秒超时和 45 秒批次预算；整个刷新没有独立的统一硬截止时间。

### 外部接口配置

| 用途 | 当前请求与规则 |
| --- | --- |
| 浏览器发现 | `GET https://api.github.com/search/repositories`；三个近期创建区间及一个年度区间，限定 `is:public`；每组前 100 项，年度轮换 |
| 持久化发现 | 同一 Search 接口；3、7、30 天、滚动三年窗口内的四个年度及三个星数分层活跃通道共十组，限定公开性；默认每组两页，按完成时刻续跑 |
| 星数分层打捞 | `--harvest` 模式替代常规发现：按星数区间递归切片（每片 ≤1000 条）全量翻页收录范围内 ≥N 星工程，请求默认间隔 2.2 秒；每周一 02:15 批次对 ≥1000 星段增量执行 |
| 元数据采集 | `GET https://api.github.com/repos/{owner}/{repo}`，按队列逐仓库更新 |
| 官方历史 | `GET https://api.github.com/repos/{owner}/{repo}/stargazers/history?per_page=6&page=1`，保留六条周记录 |
| 描述翻译 | Google 翻译优先（每条最多 1500 字符），MyMemory 兜底（`en\|zh-CN`，最多 450 字符）；采集器每轮持久化翻译一批（默认 50 条），浏览器按钮即时补译 |

仓库与搜索请求配置 `X-GitHub-Api-Version: 2022-11-28`，官方历史请求配置 `2026-03-10`。此表记录当前代码配置；实际接口支持、权限与跨域可用性需在目标部署环境验证。

翻译默认并发为 3，最高 4，每条 5 秒超时，页面整体 20 秒取消计时。服务出现失败后停止继续取新任务，成功项保留原文与翻译来源。

持久化翻译由采集器在元数据与历史阶段之后执行，与 GitHub 请求预算相互独立。每轮默认翻译 50 条尚未有中文描述的描述，`--translate-limit N` 与 `--no-translate` 可调整；排序优先上周官方新增达到 100 的热门工程，再按总 Stars 降序。译文与翻译时刻写入快照的 `descriptionZh` / `descriptionZhAt`；元数据刷新时原文未变则保留译文，原文变更则译文失效等待重译。配额耗尽或服务异常时本轮翻译停止，未翻译工程保留原文，后续轮次继续。

### 按需生成工程摘要

`IntersectionObserver` 观察各个榜单和目录内的摘要栏。工程在屏幕内停留 220 毫秒后加入队列，每页同时最多发起两个请求。后台标签页暂停发起新请求。同一仓库的多个位置按全名、创建时间与推送时间复用请求。摘要以转义后的纯文本直接显示在工程名称下方，保留详情供核对原文。

本地服务的 `GET /api/readme-summary?repo=owner/name` 要求请求头 `X-Pulse-Summary: 1`，只处理当前目录中可访问的仓库。读取公开文档时不附带 GitHub Token，最多读取开头 32 KiB。启用 DeepSeek 后，仅由服务器提交仓库名和所读正文的前 12,000 个字符。静态部署、模型不可用或额度用完时，按章节与列表提取文档原句并按需翻译。未取得可用摘要时保留仓库简介。

`.scratch/readme-summaries/` 中的摘要缓存独立于采集快照。新推送或七天到期后复查文档，内容未变时复用已生成或校对的摘要。按服务器本机自然日，按需摘要、四板块自动摘要和 DeepSeek 分类复核共享 100 个请求名额。调用前先独占创建仓库标识，再原子认领共享名额。两种摘要共用一个仓库标识，分类单独标识，因此同一仓库每日各可申请一次摘要和一次分类。调用失败不退回名额，缓存命中不占名额。

### 榜单更新后补齐

启用自动补齐后，常驻看板服务在启动时检查当前目录，随后监听 `src/data/directory.json` 的原子替换。常规定时采集和补采每次发布新榜单后，服务都按新目录重新计算重点工程并补齐中文摘要。后台每 30 秒复查一次目录版本，避免遗漏发布事件。关闭浏览器不影响这项检查。

`scripts/summary-backfill.mjs` 在同一进程内避免任务重入。临时故障后允许重试，服务重启后复用缓存和当日名额记录。当日额度用尽后暂停，服务器本地日期切换后重新检查最新目录，只继续处理仍在重点板块内的缺口。

`scripts/summary-priority.mjs` 以未筛选的可用目录为基础，沿用 `/api/boards` 的选择器，取 7 日和 30 日飙升榜、3 日、7 日和 30 日新建工程榜的完整排名，以及业务观察中电商与零售、直播电商的全部分页。业务区按共同截止日的周增星、总 Stars 降序排列，再按仓库全名升序排列。缺少增星日界时仍选取符合创建和维护窗口的业务工程。

按上述顺序轮流取七组的同一名次，按仓库全名忽略大小写去重，保留原目录对象。先确定榜内名额，再跳过已有中文用途、当日已尝试或近期确认无 README 的工程。剩余额度不会触发榜外高星递补。

启用补齐后，`scripts/summary-status.mjs` 按重点板块当前缺口预留名额。浏览缺少中文用途的重点工程时可直接申请这些名额。其他工程及已有中文用途的复核请求只能使用预留之外的名额。预留本身不计用量。

在自动摘要任务已启用时，设置 `GITHUB_PULSE_CATEGORY_BACKFILL=1` 或创建 `.scratch/readme-summaries/category.enabled` 可在服务启动时启用分类复核。每完成一轮四板块摘要补齐，服务按当前目录版本检查复核队列，之后每分钟复查。每批按总 Stars 降序最多复核 8 个工程。除当前摘要缺口外，分类还要给后续摘要预留名额。基础预留按本机整点释放。过去 3 天中至少 2 天有上午及当前时段之后的下午完成记录时，取从当前整点至午夜的历史单日新增峰值和最近 60 分钟新增量的较大值。额外预留至少保留基础预留的一半，累计释放最多为基础进度的 1.5 倍。记录不足沿用基础预留。23:45 只保留真实缺口。缺口未知时暂停分类复核。

后台一次只处理一个工程，与按需请求共用同一服务实例。每次处理后复查当日可用名额，在模型请求前通过同一套文件独占机制认领。若等待 README 或模型凭据时已跨过午夜，跳过该请求。后台没有取得名额时不会逐项调用免费翻译。前台仍可按需使用正文提取。

### 中文摘要进度

页面可见时每 30 秒读取一次 `/api/collection-status`，切回页面时立即更新。启用自动补齐且尚有额度时显示“榜单更新后补齐”。`summary.usage` 分列按需摘要 `onDemand`、自动摘要 `backfill`、分类复核 `classification` 和来源未知 `unknown`。旧响应缺少分类字段时按 0 计。剩余数包含预留名额。

`summary.groups` 按飙升榜（`surge`）、新建工程榜（`newGrowth`）、电商与零售（`ecommerce`）、直播电商（`livecommerce`）返回已有数、总数和待补数。页面用已有数除以总数计算覆盖率，空板块显示“—”。同一板块内跨周期去重，跨板块分别计数。`summary.focus` 汇总四个板块的去重并集，与补齐队列共用工程范围。各板块复用并集的一次缓存扫描。`summary.coverage` 另列全目录缺口。搜索、领域筛选和翻页均不改变统计范围。

`scripts/summary-coverage.mjs` 按仓库全名和创建时间匹配缓存。用途含中文即计入已有摘要，包括正文提取、已校对和等待复核的结果。无文档、仅有非中文用途或属于同名旧仓库的缓存不计入。并发请求共享扫描，只重读新增或发生变化的缓存文件。查询进度不抓取 README，也不申请模型名额。

`scripts/summary-runs.mjs` 将本轮结果、工程明细和四个板块去重后的仓库标识一起原子写入 `.scratch/readme-summaries/backfill-state.json`。每轮结果和明细同时追加到原有的 `backfill.jsonl`。无有效快照时从日志末尾取最近一轮有效记录，跳过历史补录。接口通过 `summary.lastBackfill` 返回同一轮的汇总，页面按北京时间显示结束时间（`at`）。首次缺少比较记录时，新增入榜显示“—”。旧日志无法确定的数值也显示“—”。

| 字段 | 统计口径 |
| --- | --- |
| `added` | 本轮四板块并集相对上轮新出现的仓库，含已有缓存的工程。仅更换板块或名次不计入 |
| `generated` | 本轮自动生成并保存的摘要，包含补齐的往日缺口，与新增入榜数独立 |
| `failed` | README 无内容或读取失败、模型生成失败或保存失败。缓存命中、额度不足和未尝试的工程不计入 |

展开“补齐历史”时才请求 `GET /api/summary-history`，展开期间每 30 秒刷新，不调用模型。服务合并最近一轮快照和日志末尾最多 512 KiB 的有效记录，按时间去重并倒序返回最近 10 轮。勾选“只看有变化”时请求 `/api/summary-history?changes=1`，先筛出新增、成功或失败至少一项大于零的轮次，再取最近 10 轮。

历史接口只返回允许公开的汇总字段、经校验的仓库全名和按错误码映射的中文失败原因。展开一轮可按类别查看工程并跳转 GitHub，旧记录缺少明细时明确提示。“历史补录”标记按本地摘要缓存、自动补齐额度及仓库记录核实的成功批次，时间取该批最后一次保存摘要的时间。

## 持久化采集流程

CLI 先读取三类数据，解析 Token，再为官方历史分配约三分之一预算，执行历史刷新并原子保存。实际历史请求数从总预算中扣除，剩余预算交给元数据采集；历史专用模式在此结束。

元数据采集先通过三个近期窗口、滚动三年窗口内的四个年度和三个星数分层活跃通道发现候选仓库，再更新已有仓库。搜索结果同样保存当日 Stars。每轮开始时先裁剪注册表：创建时间已超出滚动三年窗口的可用工程连同其 Stars 历史一并移除，无注册项对应的孤儿历史记录同步清除；创建时间未知的工程保留。待更新队列按"等效陈旧小时"排序：基础值为距上次成功采样的小时数；上周官方新增达到 100 的热门工程加 48 小时，最近推送落在 24 小时边界附近（18–36 小时）的工程加 24 小时；时间相同时优先补齐未知创建日期。本轮发现阶段已更新的仓库不会重复请求。

成功更新元数据后才推进 `fetchedAt` 并写入当日 Stars。仓库改名或重定向时，将旧名称历史迁入新名称并清除旧注册别名。

### 失败与退出规则

| 情况 | 元数据采集器行为 |
| --- | --- |
| 单仓库错误 | 保留最后成功数据，记录尝试与错误，通常一小时后再尝试 |
| 仓库接口 404 或明确返回 `Repository access blocked` | 暂时退出目录和榜单，记录访问状态。保留成功采样，七天后按原数字 ID 复查。404 无法区分删除和转为私有 |
| 额度充足且无其他限流信号的普通 403 | 保持仓库可见性，单独冷却七天，继续采集其他仓库 |
| 返回非公开仓库 | 清除该仓库敏感元数据与本地 Stars 历史，保留不可用注册状态 |
| HTTP 401、429，或 403 表明限流或无法确认剩余额度 | 停止当前采集，读取 `Retry-After` 或限额重置时间，保存延后状态 |
| 响应头剩余额度不足 | 按 core 和 search 分别判断，默认预留 5 次请求，停止相应请求 |
| 连续五次请求失败 | 停止剩余采集，保留本轮已成功结果 |
| 超过请求或时间预算 | 停止发新请求，后续运行继续最旧样本 |
| 本轮没有元数据成功 | 单独运行采集器时状态为 failed，退出码 1，成功采样时间不变。定时任务仅核实下架且无失败或生效中的退避时视为正常完成该阶段 |
| 部分元数据成功 | 成功结果持久化，退出码 0；有失败、不可用或待覆盖项时状态可为 partial |

持久化发现遇到 `incomplete_results` 时仍接收已返回的有效条目，并标记覆盖不完整；浏览器 Search 则拒绝整轮搜索结果。两者处理不同，均不能将局部结果称为完整全站采集。

官方历史在近期新建和已有工程两条通道间交错，保留三日候选与热门优先；每通道约三分之一请求由公平队列分配给缺失和最旧历史。小预算批次持久化轮转位置，逐仓库尝试时间与短暂失败冷却避免相同失败项反复占位。默认两小时 TTL；历史不完整项即使未过 TTL 也可补齐。认证或限额错误立即停止，批次累计三次失败停止。新响应若使仍有效的完整窗口变为未知，保留整份旧记录及真实采样时刻，不拼接未完成日。历史专用模式仅在存在失败且本批没有更新时返回非零；成功新鲜缓存无需重复请求。

### 文件发布与并发

写入采用同目录临时文件后重命名替换。发布顺序为官方新增历史、本地 Stars 历史、元数据快照；快照最后发布，以降低声明了新样本却没有对应本地历史的风险。

每个文件的替换是原子的，三个文件整体没有事务或统一版本锁。单个本地服务进程内通过 `collecting` 避免重入；Actions 使用 concurrency group 串行执行。跨进程通过 `.sync.lock` 互斥，活进程的锁不因年龄超过 30 分钟被回收；确认原进程退出后才接管。随机持有者标识保证只有取得锁的进程可释放，短期 `.sync.lock.guard` 串行化取得和释放操作。整体数据版本一致性仍可进一步完善。可选的 SQLite 镜像在 JSON 写入之后执行，只读 JSON，不改变上述发布顺序与锁语义。

## 参数与运行设计

### 参数基线

| 项目 | 当前值 |
| --- | --- |
| CLI 默认仓库更新上限 | 750 |
| CLI 默认总请求预算 | 900；本地服务与 Actions 显式设置为 800 |
| CLI 默认发现页数 | 每个窗口 2 页；参数允许 1 至 10 页 |
| 本地服务发现页数 | 每个窗口 1 页 |
| 元数据单请求超时与执行预算 | 20 秒；默认 20 分钟 |
| CLI 官方历史执行预算 | 5 分钟；请求数量不超过 limit 和分配预算 |
| 浏览器官方历史批量 | 无 Token 最多 40，有 Token 最多 120；时间与额度可能提前终止 |
| 浏览器后台刷新 | 页面可见时每 30 分钟 |
| 本地持久化采集触发 | 每两小时；启动时检查距上次采集开始或成功采样的间隔 |
| Actions 触发 | cron `17 */2 * * *`，即 UTC 偶数小时 17 分，上海时间偶数小时 17 分 |
| Actions 运行时与任务超时 | Node.js 22；任务 30 分钟 |
| artifact 保留时间 | 30 天 |

CLI 每次正常同步先用已有可用仓库补历史，再发现和采集元数据，因此本轮刚发现的仓库通常在后续批次补历史。长期覆盖速度需要根据实际额度和集合规模衡量。

### 本地运行

执行 `npm run dev` 后服务监听 `127.0.0.1:4173`，可用 `PORT` 修改端口。`npm run preview` 使用同一个服务实现。服务默认只读；显式设置 `GITHUB_PULSE_AUTOSYNC=1` 后才通过共享协调器自动采集。已安装 v2 任务时，旧直接 CLI 自动触发将零请求退出，手动直采需 `--manual`。运行日志与覆盖备份按保留策略清理：计划任务每轮开始前保留最近 200 轮、删除超过 14 天的运行日志，`coverage.jsonl.prev` 超过 64 MB 时删除；也可手动执行 `npm run prune:logs`。

Windows 双击 `start-dashboard.cmd` 调用 PowerShell 启动脚本，复用已运行服务或以隐藏窗口启动 Node.js，并打开浏览器。日志位于 `.scratch/dashboard.log` 与 `.scratch/dashboard-error.log`。关闭浏览器不结束服务。

长期采集依次尝试环境变量 `GITHUB_TOKEN`、已有 `gh auth token`，再使用未认证请求。浏览器会话 Token 不会传递给本地采集器。

### 静态部署与远端采集

部署页面、样式、脚本以及元数据、本地历史、官方历史 JSON，并保留模块相对路径；精简加载还需要发布 `precomputed.json`、`directory.json` 与 `src/data/directory/`（索引 + 块）。只发布前两者的旧部署会退化为目录文件精简模式，仍可工作但首屏目录体积较大。服务器应仅发布这些公共资源，不能把 `.git`、凭据、脚本或本地日志一并暴露。

GitHub Actions 定时或手动运行采集，使用 `contents: read` 与 `actions: read` 权限。每轮将上一轮滚动 artifact `github-data-latest` 中的三个根目录 JSON 与 `data-manifest.json` 解压到 `src/data`，由 `validate-data-artifact.mjs` 校验结构并按清单核对字节数与 sha256。采集步骤成功或失败后，均校验文件完整性再发布（保留 30 天）；采集失败仍使任务失败，但不丢弃已保存的有效进度。损坏、缺失的产物不发布；清单只声明部分文件或与文件不一致同样失败，没有清单的旧 artifact 仍按原规则校验。数据不再提交进仓库。采集器 partial 可退出成功，工作流成功并不表示全量覆盖。

数据文件不进仓库，因此没有"部署流程读取最新数据提交"的耦合；当前工作流不含网站部署步骤。工作流配置本身不证明远端已启用或运行成功。

## 安全与兼容性

Token 仅附加到 GitHub 请求头，浏览器保存在 `sessionStorage`，不回填可见输入值；历史缓存与主题存于 `localStorage`。存储不可用时继续使用内存状态。描述、名称和翻译结果在插入 HTML 前转义，仓库 URL 从校验过的全名构造，外链使用 `noopener noreferrer`。

本地服务只接受 GET 和 HEAD，并使用公共文件白名单与路径检查。返回 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 和 `Cache-Control: no-cache`；仅监听本机地址。文本资源附带 `ETag` 与 `Last-Modified`，`If-None-Match` / `If-Modified-Since` 命中时返回 304，数据文件保持 no-cache，让每次刷新都复核版本。

页面使用原生模块、顶层 await、Fetch、AbortController 和 `AbortSignal.any`、`AbortSignal.timeout` 等能力，目标为支持这些 API 的现代浏览器。CSS 包含窄屏布局与减少动态效果设置。实际最低浏览器版本和视觉回归矩阵尚未定义。

## 验证与后续完善

`npm test` 覆盖统计、采集、页面、身份合并及 CI 数据恢复：

| 测试文件 | 主要覆盖 |
| --- | --- |
| `tests/boards.test.mjs` | 新榜创建资格、三日汇总、日界、飙升榜与加速度、三年窗口 Top30、跨年、分层活跃发现及预算续跑 |
| `tests/data.test.mjs` | 数据标准化、精确基线、筛选、分类、评分、搜索采样与翻译 |
| `tests/summary-priority.test.mjs`、`tests/summary-coverage.test.mjs` | 重点板块范围、按名次轮流选取、跨区去重、仓库身份和缓存增量统计 |
| `tests/summary-backfill.test.mjs`、`tests/summary-scheduling.test.mjs` | 服务启动与榜单发布后补齐、按需与后台共用额度、并发和跨日处理 |
| `tests/star-activity.test.mjs` | 官方周数据校验、完整日窗口、缺周、跨日、缓存和限额 |
| `tests/sync.test.mjs` | 同日与跨日采样、队列优先级、描述翻译持久化、续跑、限额、失败、公开性、重命名、超龄裁剪、原子写入与 SQLite 主存储降级/清单刷新 |
| `tests/ui.test.mjs` | 模拟 DOM 下的实际应用渲染、模式切换（server-lite / static-lite / lite / full）、分块按需请求与筛选、榜单条数、错误保留与外部文本转义 |
| `tests/repository-state.test.mjs` | 稳定 ID 去重、同名不同身份隔离、译文保留、改名与两类历史迁移 |
| `tests/artifact.test.mjs` | 实际 ZIP 恢复路径、失败批次发布条件、产物完整性校验与清单校验（篡改、缺项、旧 artifact 无清单） |
| `tests/fill-history.test.mjs` | 新统计日补齐、已覆盖跳过、单次尝试、冷却、共享预算、截止时间与十三轮阶段协调 |
| `tests/pulse-store.test.mjs` | JSON 与 SQLite 的导入/导出逐字节一致、键顺序、事务回滚、残留清理、按数据集保存互不覆盖、`loadDatasets` 回退与 CLI 退出码（Node 22.13+，旧版本自动跳过） |
| `tests/manifest.test.mjs` | 清单字节数/sha256、确定性顺序、写读往返、篡改/缺失/缺项检测、派生文件可选纳入与 CLI |
| `tests/db-primary.test.mjs` | 真实入口 + 假 fetch：空库冷启动、数据库非空时优先读取、双写后 JSON/数据库/清单一致、artifact 校验通过（Node 22.13+） |
| `tests/serve-http.test.mjs` | 白名单服务 200/304、ETag/Last-Modified、gzip、405 与隐藏路径；目录索引/块可读而其它目录文件不可读 |
| `tests/precompute.test.mjs` | 预计算与浏览器装配结果一致、字段白名单、业务计数、CLI 与数据库数据源；目录分块顺序/计数/拼接、`--dry-run` 不落盘 |
| `tests/ci-fixtures.test.mjs` | CI fixture 数据集结构与官方周历史、预计算/目录非空榜单、目录索引与块顺序、同一 `now` 逐字节幂等、超过 1 MB 的真实快照保护与 CLI |

自动化验证之外还需完成实际浏览器布局与键盘操作、本地文件白名单及启动脚本、真实接口权限、Actions 和静态部署更新链路的环境验收。干净检出上的无头 Chrome 端到端流程由 `.github/workflows/e2e.yml` 覆盖，本地视觉与交互仍以人工验收为准。

下一阶段完善数据发布版本一致性与真实环境可观测状态，再根据目标规模决定存储与页面性能优化。产品优先级和待明确事项统一维护于[需求说明](requirements.md)。

## 本机每日全量增星历史维护

按上海时间每天执行十三轮。00:05、01:10、02:15、03:20、05:30 进行采集和有界发现，每周一 02:15 增加分层打捞。北京时间 08:00 切换完整统计日，随后在 08:05、09:10、10:15、11:20、12:25、13:30、14:35、15:40 执行八轮历史维护，关闭翻译，维护完成有余量时可发现新工程。计划间隔至少 65 分钟，协调器默认运行上限 50 分钟，任务上限 55 分钟。

`scheduled-sync.ps1` 调用 `sync-scheduled.mjs`，整轮共用采集锁和请求预算。先补增星历史，重点工程包括最近 30 天新建、最近两周中任一周新增至少 100 星、增星未知或入选电商与零售、直播电商任一板块的工程。`collection-coverage.js` 复用业务板块选择器去重，并统一统计全目录基础信息。基础信息按重点、其他工程的顺序定向更新，每轮最多 3000 条。

`fill-star-history.mjs` 从公开可用且处于三年范围内的工程中选择周/月历史缺失或截止时间不匹配的工程。共同截止时间距今满一个统计日时，旧窗口必须重新获取，即使缓存尚未满两小时。已完整覆盖当期窗口的记录跳过。每批最多 500 次，每个工程每轮只尝试一次。成功记录及冷却状态逐批原子保存，不生成缺失日计数。

历史接口返回 404 或明确的仓库封锁时，常规与补偿轮次都会优先核验仓库。即使当天已采集过基础信息，只要历史错误发生在最近一次成功采样之后，仍需复核。仓库接口确认公开后，同一次历史错误不再触发优先复核。确认暂不可用的工程在冷却结束后按稳定 ID 复查，同一工程恢复公开时清除旧冷却并沿用历史。搜索命中不能直接解除访问标记。

协调器在约 50 分钟截止前停止新工作；常规采集的历史、元数据、候选探测和翻译都受剩余时间约束，计划任务另设 55 分钟上限。历史接口返回限额等待后结束剩余阶段；元数据失败仍尝试保存可用历史，并保留失败退出状态。GitHub Actions 仍使用独立的有界采集入口。

完成轮次的阶段请求数、补齐数量及前后覆盖写入 `.scratch/scheduled-sync/coverage.jsonl`。每次任务的标准输出、错误输出仍分别保存。当前缓存已完整覆盖时，历史补齐可零请求结束。历史接口冷却中的公开工程仍计入待补数量，已确认不可用的工程退出公开覆盖统计。

实际启动还受 `.scratch/scheduled-sync/last-start.json` 的 60 分钟间隔保护，检查与写入均在采集锁内进行。开机补触发、延迟触发或手动重复启动若过近，将零请求结束并在覆盖日志标记 `minimum-interval`。安装器导出并校验每日触发器（`DaysInterval=1`、无 `EndBoundary` 和 `DeleteExpiredTaskAfter`），保存任务定义及登记信息；每次实际任务运行结束自动调用 `check-sync-task.ps1 -WriteRegistration` 刷新 `LastRun` / `NextRun`，避免登记只在安装时更新。任务是否存在可由 `check-sync-task.ps1` 快速复核。

新版唯一任务为 `\GitHubPulse\GitHub Pulse 每日同步 v2`；共享配置位于 `sync-task-config.psd1`。旧根任务只停用并备份，旧定义缺少 `-ScheduleRevision v2` 时禁止采集。健康检查同时检查任务路径、完整时段、S4U 和入口标识，避免只验证每日间隔却漏掉登录方式或动作被替换。网页服务默认不采集；显式自动采集也经共享协调器。旧进程随后调用 CLI 时由 v2 登记文件拦截，不需要强制终止正在采集的进程。


实际采集前通过 `GET /rate_limit` 查询账户 core 额度，与未过期的响应头余额取较小值。单轮所有阶段合计最多 4600 次请求，另保留 100 次 core 额度。预检失败则不发采集请求。各阶段逐次检查响应头，触及保留量或遇到全局限流时共享退避时间。搜索另保留 5 次额度。`scheduled-policy.mjs` 按日界后八轮共 36800 次请求估算容量，历史需求按全部可用工程数乘以 1.1 估计，若还要全量更新元数据，预估成本再乘以 2。`canFinishToday` 仅估算可重试的剩余历史和全目录元数据能否在剩余固定轮次内完成。日界未更新、可重试历史缺口超过 1% 或额度已被维护需求占满时暂停扩样。凌晨每轮最多接纳 250 个新身份，超出部分进入 `discoveryQueue`。同名仓库更换官方 ID 时清除原身份的历史和注解。

`coverageComplete` 要求全部可用工程在当前完整统计日没有可补采的历史缺口。冷却会在本统计日内结束的工程仍要安排重试，跨统计日冷却的工程保留缺口统计，不阻塞当日验收。`status=complete` 还要求全部可用工程的每日元数据核验完成且候选队列为空。容量预检只作预警。中间轮次未齐为 `partial`，最终历史轮每日验收未齐退出 2，接口额度阻断为 `blocked`，执行错误为 `failed`。预检及最终状态分别落盘 `capacity-preflight.json` 和 `latest-status.json`，`minimum-interval` 跳过不覆盖最终状态。

`recovery-policy.mjs` 为持久化补偿状态机。目标是当前 UTC 完整统计日终点，元数据单独按北京时间零点换日，需当日成功采样且有核验创建时间。凌晨实时进度更新时保留昨日元数据档案，避免把当日新缺口记成昨天漏采。`daily-state.json` 分别记录 `historyComplete`、`metadataComplete`、`pending`、重点工程缺口 `metadata.pending`、全目录缺口 `metadata.totalPending`、`attemptCount`、`stalledAttempts` 和 `nextRunAt`。末轮触发后 65 分钟（北京时间 16:45）仍未通过验收标记 `overdue`，仍继续重试；切换目标日后将未完成旧日存档为 `missed`，不篡改为成功。`check-sync-task.ps1 -RequireCoverage` 同时核对当前目标日的验收和两项任务配置。

`src/data/repository-exclusions.js` 是永久排除清单，按稳定 `githubId` 与仓库全名双重匹配，改名后也不会重新进入采集。`sync-github-data.mjs` 在注册表载入、发现/打捞接纳、元数据队列和翻译队列中过滤；`fill-star-history.mjs`、`star-activity.js` 与 `github-data.js` 在历史覆盖、星史刷新和看板装配中再次过滤，排除项不参与任何榜单、订阅或扩样。`scripts/prune-excluded-repositories.mjs --apply` 负责从既有快照、星史和活动缓存中清除对应样本及尝试状态。

独立 S4U 任务每 15 分钟执行覆盖检查。距上一轮实际启动和下一固定任务各至少 65 分钟，最早 16:45 执行补采。守护优先给历史留足额度，再按可用性复核、重点、普通工程顺序更新基础信息，每 250 次请求保存检查点。没有进展时按 65、130、260 分钟退避，同时遵守仓库冷却和全局限流。只读巡检不推进实际启动时间，源数据未变、发布版本一致且文件完整有效时跳过预计算。超过 6 小时、上次发布失败或产物缺失时重建，采集器持锁期间不发布检查点。

日间和晚间只在历史符合当期目标、全目录没有可立即处理的基础信息缺口、剩余时间至少 2 分钟且预算至少 2 次时追加发现。每次只请求一页北京时间当天创建的公开仓库，按总 Stars 排序，最多新增 50 个，并按剩余请求为这些工程补历史。`coverage.daytimeDiscovery` 记录最近搜索，至少间隔 2 小时。保留常规发现轮转记录及候选队列。守护在 `discoveryPlanned` 为真时可以在已完成验收后继续执行该计划。
