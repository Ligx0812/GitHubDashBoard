# GitHub Pulse

查看公开仓库的真实计数和代码活动：近 7 / 30 天飙升 Top30（不限创建时间）、近 3 天新建工程增星 Top10、每周新建工程增星 Top10、每月新建工程增星 Top30，以及近三个创建年份各年总星 Top30。只收录近三年创建的工程（滚动窗口，超龄自动移除）。零运行依赖，Node.js 20 或更新版本。

## 需求与设计文档

文档入口见 [文档索引](docs/README.md)。[需求说明](docs/requirements.md) 汇总产品范围、功能、统计口径与验收标准；[技术设计](docs/design.md) 说明架构、数据模型、采集流程及部署约束。当前实现与后续规划分开维护，历史审计记录用于追溯。

## 运行

Windows 可直接双击项目目录中的 `start-dashboard.cmd`，自动在后台启动服务并打开浏览器；重复点击会复用已运行的服务。关闭浏览器不会关闭服务，重启电脑后再次双击即可。启动日志保存在 `.scratch/dashboard.log` 与 `.scratch/dashboard-error.log`。

运行日志按保留策略自动清理：计划任务每轮开始前保留最近 200 轮、删除超过 14 天的日志，`coverage.jsonl.prev` 超过 64 MB 时删除，服务日志超过 5 MB 时滚动为 `.1` 备份；也可手动执行 `npm run prune:logs`（加 `-- --dry-run` 只统计不删除）。

也可在终端运行（需要保持该终端中的服务运行）：

```bash
npm run dev
```

打开 http://localhost:4173 。首屏读取保存的快照，随后自动请求 GitHub 公开 API，不必填 Token。浏览器每 30 分钟刷新一次；手动刷新、搜索、领域筛选、主题切换均可用。

**局域网正式部署**

需要让同一局域网内的设备直接输入 IP 打开时，以管理员身份运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-dashboard-service.ps1
```

安装器默认把服务绑定到 `0.0.0.0:80`，注册开机启动的 `GitHub Pulse Dashboard` 计划任务，并添加仅限 Private 网络的 TCP 80 入站规则。安装完成后访问 `http://<本机局域网 IP>`，不需要保持 cmd 窗口；Node 进程退出后会自动重启，日志保存在 `.scratch/dashboard-service.log`。如果本机 IP 会变化，建议在路由器上为这台电脑设置 DHCP 地址保留，或改成静态 IP。

局域网 HTTP 适合内部使用。要让公网通过 IP 访问，还需要公网 IP、路由器端口映射或云服务器反向代理；不建议把本机服务直接暴露到公网，正式公网站点应补充 HTTPS、访问控制和防火墙策略。

飙升榜与新建工程榜默认预览前 5 名，可展开完整 Top10 / Top30；工程目录每页 15 项，使用整页滚动。目录优先按主榜共同截止日的周新增排序，旧缓存和未知增长随后按总 Stars 排序，旧缓存显示实际截止时间。手机端采样概览默认收起，点击可查看完整指标与历史覆盖率。工程名称链接到 GitHub，行内“详情”可展开完整描述、原文、次分类、Forks 和采样信息。一周趋势图与辅助净增切换已移除；侧栏高亮随阅读位置更新。左侧“业务观察”分别列出近三年创建、近两年内仍有推送维护、当前样本中可访问的“电商与零售”和“直播电商”工程，两个赛道独立识别、独立分页，按 7 日新增排序并支持搜索；识别规则和范围披露在各自面板说明中。

本地网页服务默认只读，不再随启动或每两小时额外采集。本机自动采集由八轮系统任务统一负责。显式设置 `GITHUB_PULSE_AUTOSYNC=1` 可让服务通过同一协调器发起有界热榜采集，共用锁和小时保护。安装新版任务后，旧服务直接调用采集 CLI 会以 `managed-scheduler` 零请求退出；需要直接手动采集时显式传入 `--manual`，例如 `npm run sync -- --manual --limit 300 --budget 450`。直播电商的精确种子只在显式传入 `--business-seeds` 时补采，避免日常巡检被固定名单挤占：`npm run sync -- --manual --no-discover --no-translate --business-seeds`。

浏览器每批查询近 3 / 7 / 30 天新建候选和一个创建年份，每组取按总 Stars 排序的前 100 个结果，四个年度在成功批次间轮换。近期查询多覆盖一天以容纳接口日界差异，入榜时仍严格按实际统计窗口筛选；不设最低 Stars 入榜门槛。结果合并进已收录集合，再读取官方历史计算增星。搜索不是全站扫描，分类和榜单只对当前采样集合有效。

Token 为可选项，只发往 GitHub，并保存在当前标签页的 sessionStorage；旧版 localStorage Token 会迁移后删除。也可在控制台执行 `githubPulse.setToken('')` 清除会话 Token。不要把 Token 写入仓库文件。

## 数据与统计口径

三日 Top10、周 Top10、月 Top30 只纳入对应窗口内新建的仓库，使用 [GitHub Star History API](https://docs.github.com/en/rest/activity/starring#get-repository-star-history)：`GET /repos/{owner}/{repo}/stargazers/history?per_page=6&page=1`，版本 `2026-03-10`。汇总最近 3/7/30 个**完整统计日的新增 Stars**，创建窗口与增长窗口相同，采用共同日界。旧工程无论涨星多少都不参与这些主榜。当前未结束统计日的新建工程下一统计日再纳入；日界按接口周时间戳确定，不声称精确滚动小时或 UTC 日。新增不扣除取消收藏，所需历史未知时不补零。

页面增长指标与榜单固定使用官方新增 Stars，统计截止时刻直接显示在标题附近。主榜显示窗口、候选、有效覆盖和待补数量，并非 GitHub 全站 Top。近三年总星榜按当前 UTC 年及滚动三年窗口内的创建年份分别取 Top30，按最近成功采样的累计 Stars 排序；当前年默认展开，其他年份可折叠，领域筛选后重新排名。

官方历史保存在 `src/data/star-activity.json`，浏览器也会缓存成功结果。缓存两小时后分批更新；截止时刻取采样时已结束的统计日，并限制在接口实际返回的最新周末。周日不要求存在空白的新周记录。延迟或失败时保留距今不足七天的完整历史，明示实际截止时间；排名优先最近的完整日期，同日采用多数记录的日界。七天以上旧历史不入榜，未结束日的占位零与部分计数不参与。API 返回缺周、无效数据、限额、错误或超时时保留缓存；未知数据不会补零（仅核验创建时间之前的统计日可确定为零）。页面显示错误及覆盖数量，可配置 Token 后重试。浏览器每批最多请求 40 个工程，有 Token 时最多 120 个，优先补缺并逐步展示成功结果。

`npm run sync` 优先将约三分之一请求预算用于官方历史，剩余预算采集元数据；本地后台服务与 GitHub Actions 均使用该流程，历史文件随工作流一起发布。历史队列保留新建与已有工程两条通道，每通道约三分之一名额用于最久未服务的记录；小预算批次保存轮转位置，避免热门工程长期挤占旧历史。失败工程短暂冷却并记录尝试时间，不阻塞后续候选。新响应若使仍有效的 3/7/30 日或上周历史由已知变未知，则保留原完整缓存与原采样时刻，不拼接未结束日。

仅补齐官方历史可运行 `npm run sync:history -- --limit 300 --budget 300`。按当前榜单缺口连续分批补齐可运行 `npm run sync:fill`，每批最多 500 次请求，每轮最多 4600 次、45 分钟；遇到限额或只剩冷却项时提前结束。浏览器中的 Token 不传给后台；命令行使用已有 `GITHUB_TOKEN` 或 `gh` 登录。额度不足时等待限额重置，不需要等待 7/30 天累积。

| 内容 | 口径 |
| --- | --- |
| 已收录工程 | 已保存快照与当前公开 API 样本的并集；404/不可公开访问项不参与榜单 |
| Stars / Forks / Open Issues | GitHub API 原始计数；未知值显示 —，页面加载和刷新不生成模拟增量 |
| 每日更新 | 最近推送时间 `pushed_at` 位于当前时间前 24 小时内；不以涨星代替代码更新 |
| 日 / 周 / 月净增 | 当前 UTC 日成功采样的 Stars，减去精确前 1 / 7 / 30 个 UTC 日期最后保存的 Stars；包含取消收藏，允许负值 |
| 净增时间精度 | 按日采样的差值，并非精确滚动 24/168/720 小时事件数；某日期基线缺失就显示“暂无基线”，不找最近日期凑数 |
| 一周 / 一月飙升榜 | 全部已收录工程按最近 7 / 30 个完整统计日官方新增 Stars 排名，各取 Top30，不限创建时间；历史日界不一致或缺失的工程计入待补，不补零 |
| 加速上升标记 🚀 | 本周官方新增 ≥ 上周 3 倍且本周 ≥ 20 颗；上周为零且本周达标的标记为“新爆发”；上周历史缺失则不标记 |
| 三日 / 周 / 月新建增星榜 | 仅对应 3/7/30 个完整统计日内新建工程，按同一窗口官方新增排序，取 Top10/Top10/Top30；先分类与搜索，再排名 |
| 近三年总星榜 | 按 API `created_at` 的 UTC 年分组，每年按当前累计 Stars 取 Top30；不是当年新增或年底历史榜 |
| 分类 | 本项目按 topics、描述、名称、语言加权推断；主分类用于筛选，详情中最多展示三个次标签；十个领域加未分类，不是 GitHub 官方分类。规则版本变化后自动重算，人工修正可通过 `categoryOverride` 保留 |
| 商机研究分 | 自定义参考分；增速项使用官方一周新增 Stars，推送、计数、许可数据缺失则不评分；未知许可证不能当作宽松许可 |
| 贡献者 | 仓库和搜索接口不含该计数，保持未知，取消按 Stars 推算 |
| 描述翻译 | 采集器每轮持久化翻译一批工程描述为中文（默认 50 条，Google 翻译优先、MyMemory 兜底，按官方一周新增 Star 降序，飙升榜最先获得中文），原文变更后自动失效重译；`--retranslate` 可将非 Google 译文升级到更优提供商；页面默认显示中文、悬停看原文。浏览器“翻译描述”按钮走同一提供商链即时补译当前目录页的最多 15 条；失败/超时保留原文 |

准确采集时刻缺失的旧记录显示快照日期，不伪造为“刚刚同步”。旧数据中无依据的创建日期、最近推送和贡献者等字段已清空；后续真实采集会补齐。单日总数无法恢复本地净增基线；默认新增榜改用官方历史直接获取，也不补造接口缺失的记录。

未保存可追溯采集时刻的旧导入记录仅保留为待核验候选，不参加当前统计与榜单；API 成功采集后才纳入。候选数量在页面上单独披露，既不把它们当作已核验数据，也不凭记录不完整就断言仓库不存在。

仓库优先按稳定的 `githubId` 去重，缺少 ID 且无身份冲突时才按全名匹配；改名时迁移本地日快照与官方历史。同名不同 ID 不继承旧身份的历史。浏览器与采集器共用合并规则：原文未变保留中文译文，人工分类覆盖保留；浏览器每次重算时也执行滚动三年过滤，长时间打开页面不会重新计入超龄工程。

同样缺少完整采集证据的 2026-09-24 旧历史已另存 `src/data/legacy-history.json`，不再作为有效涨星基线。旧版内嵌模拟涨幅不导入，避免重新引入未经验证的差值。

## 持久化采集

```bash
npm run sync
# 只采集少量已收录仓库
npm run sync -- --no-discover --limit 35 --budget 35
# 查看结果但不保存文件
npm run sync -- --dry --limit 5 --budget 10
```

采集器按优先级分批更新：上周官方新增达到 100 的活跃工程按 48 小时陈旧对待优先刷新，最近推送落在 24 小时边界附近（18–36 小时）的工程获得次优先权，避免"每日更新"因陈旧元数据误判；其余工程按最久未成功采集排序，同等旧的记录优先补齐创建时间未知项。它按响应头限额停止，后续运行会继续未覆盖项。单仓库失败保留最后成功数据，404 项暂时退出榜单并延迟重试，全部失败返回非零退出码；失败尝试不会推进成功采集时间。

默认查询 3 / 7 / 30 天、滚动三年窗口内的创建年份，以及三个星数分层（50–500、500–5000、5000+）且近一周有推送的活跃仓库通道，共 10 组候选，每组最多两页，优先继续尚未完成的查询组；官方历史优先补齐近期新建与热门工程。只收录近三年创建的工程，超龄工程每轮采集开始时连同其 Stars 历史一并移除。少于 1000 星且近 36 小时内已采样的工程在元数据与历史队列中让位于高星工程，产能紧张时约隔日轮转；周新增 ≥100 的热门工程不受让位影响。

另有星数分层打捞模式：`--harvest --harvest-min N [--harvest-max M] [--harvest-delay MS]` 把范围内 ≥N 星的工程按星数区间递归切片（每片不超过 1000 条结果）并全量翻页收录，替代常规发现；用于把高星段覆盖率补齐到接近全量。请求间默认间隔 2.2 秒以避开搜索限额；定时任务每周一 02:15 批次自动对 ≥1000 星段做一次增量打捞。发现阶段结束后，剩余预算同轮试探新候选的官方历史，确认增长的工程立即具备入榜资格，无需等待下一轮。`--discovery-pages N`、`--limit N`、`--budget N` 可调整；所有查询仅采集公开仓库。`--no-discover` 跳过发现阶段。快照和历史分别原子替换，先写历史再写快照。

描述翻译随凌晨批次执行：`--translate-limit N` 控制单轮条数，`--translate-delay MS` 设置间隔，`--retranslate` 重翻非 Google 来源的译文。本机任务「\GitHubPulse\GitHub Pulse 每日同步 v2」（Asia/Shanghai）每天八轮：00:05 / 01:10 / 02:15 / 03:20 / 05:30 五轮采集与有界发现（元数据上限 3000）；08:05 / 09:10 / 10:15 三轮当期历史补齐与热榜维护（不发现新工程，元数据上限 300、常规阶段预算上限 450、不翻译）。相邻轮次至少间隔 65 分钟；北京时间 08:00 切换完整统计日，之后保留三个独立额度窗口。每轮共享请求预算 4600，凌晨翻译上限 250；周一 02:15 分层打捞 ≥1000 星工程，同样服从发现限速。实际覆盖受接口、网络及其他客户端共用 Token 额度影响。采集器使用 `src/data/.sync.lock` 互斥，存活进程不会因超过旧 TTL 被接管，释放锁需匹配独立标识。

八轮任务统一执行“先补当期历史缺口 → 更新元数据 → 再补新候选历史”。每轮三个阶段共享最多 4600 次请求：热榜常规阶段虽限 450 次，剩余额度仍可用于历史补齐。已完整覆盖当期窗口时跳过；新统计日即使旧缓存未满两小时也会补采。历史补齐按榜单相关性分层：每日必需集合是「近 30 天新建 ∪ 缓存一周新增 ≥ 100 ∪ 历史未知」的工程（约 2.2k / 11.8k），只有它们要求当天补齐当期窗口并计入每日验收；其余长尾按仓库名哈希分成三组，每天轮转一组，随剩余预算补齐，落后时在页面按旧缓存显示实际截止时间。历史阶段不再独吞整轮预算：日界翻转那一轮历史与元数据同时告急，先把元数据这一轮能花掉的名额（热榜档 450 次）留出来再补历史。元数据阶段按当日验收缺口定向取数（冷却项不计入），未传名单时才回到按全局最久排序；否则靠前的是轮转长尾，当日缺口几乎不会推进。每个工程每轮只尝试一次，404/失败冷却保持有效，接口限额要求等待时停止。历史 404 项会优先触发一次仓库元数据复核；只有仓库接口确认不可用才从可用样本排除。协调器目标运行时长 50 分钟，翻译和元数据按剩余时间缩减；前后覆盖率及请求数写入 `.scratch/scheduled-sync/coverage.jsonl`。

永久不可用的工程登记在 `src/data/repository-exclusions.js`，按稳定 githubId 与仓库全名双重匹配。采集器在注册表载入、发现/打捞接纳、元数据队列、星史覆盖和看板装配各环节统一过滤，不会再次请求或进入任何榜单；`node scripts/prune-excluded-repositories.mjs --apply` 可从现有快照、星史与活动缓存中清除对应样本及尝试状态。

每轮先做容量预检：三个日界后窗口共 13800 次请求，按可用工程数的两倍（一次完整历史刷新加一次当日元数据验收）再加 10% 重试余量估算联合维护需求；若仍在有效重置窗口内，进一步按响应头剩余额度减 100 次安全余量缩减当轮预算。日界未更新、每日必需集合的历史缺口超过其 1% 或维护容量不足时暂停扩样；少量历史缺口保留披露并允许有界发现，避免单个延迟工程长期饿死新建榜。扩样闸门按真实空闲额度（本窗口可用请求减去两个轴的维护需求）判断，不再由三窗口名义容量封顶；当天能否收齐由两个轴的剩余工作对比剩余窗口容量判定。每轮最多接纳 250 个新工程。三日候选为空时优先查询最近完整统计日内新建的工程。超出上限的已发现候选写入 `discoveryQueue`，候选单独披露，不计作已覆盖工程。同名仓库出现新的官方 GitHub ID 时按身份替换处理，不占扩样名额；旧身份的历史与注解不继承给新身份。

进程退出与覆盖完成分别判断。`coverageComplete` 仅表示每日必需集合在当前完整统计日无历史缺口；整体 `status=complete` 还要求该集合的每日元数据核验完成且候选队列为空。处于 404/403/451 停用期的缺口保留在待补数量里披露，但不算作当日未完成工作，也不阻塞扩样闸门。容量预检只作预警：`canFinishToday` 表示历史与元数据两个轴的剩余工作能否装进剩余维护窗口，但它不否决完成判定。每日元数据核验要求当前有效样本具有核验创建时间，且成功采样不早于该统计日对应的北京时间零点；失败或尝试时间不能代替成功采样时间。中间轮次预算用尽可为 `partial`，末轮每日验收未完成则退出码为 2；接口限额标记 `blocked`，执行错误标记 `failed`。预检和实际轮次状态分别写入 `.scratch/scheduled-sync/capacity-preflight.json`、`latest-status.json`，零请求间隔跳过不会覆盖实际轮次状态。

独立任务「\GitHubPulse\GitHub Pulse 覆盖守护 v2」每天每 15 分钟检查当前历史和每日元数据队列，使用 S4U，可在注销后运行。完整时不发 API 请求，也不更新实际采集启动时间。末轮之后仍未齐，则按仓库冷却、接口 Retry-After、额度重置和实际启动至少 65 分钟间隔自动补偿，并避让主任务前 65 分钟的窗口。补偿关闭发现和翻译，只复核缺口工程与未完成的元数据，再补官方历史；单个延迟工程不阻塞其他元数据。无进度时等待 65 / 130 / 260 分钟退避，有进度则回到 65 分钟。每轮仍共享最多 4600 次请求、50 分钟预算及同一互斥锁；元数据每 250 次请求保存一次可续跑检查点。协调器统一负责历史，避免元数据入口按 TTL 重刷已完整历史。

每日验收状态保存在 `.scratch/scheduled-sync/daily-state.json`，逐日存档在 `daily-state/YYYY-MM-DD.json`，包含历史和元数据是否完整、缺口原因、补偿次数及下次可执行时间。北京时间 12:00 尚未齐标记 `overdue` 并继续补偿；跨统计日仍未齐保留 `missed` 记录，不用新一天的成功抹掉漏采。原始接口长期不可用时不能保证某时刻全齐，也不会把未知值补零或隐藏有效样本。`scripts/check-sync-task.ps1 -RequireCoverage` 要求当前统计日的每日验收通过，同时检查主任务和覆盖守护配置。

恢复或更新本机八轮任务可运行 `powershell -ExecutionPolicy Bypass -File .\scripts\install-sync-task.ps1`。默认 S4U 登录方式，无需保存 Windows 密码，注销后可运行。八个触发器均为每日重复、无结束日期、不配置过期自动删除；安装后校验并备份定义至 `.scratch/scheduled-sync/task-definition.xml`，登记结果见 `task-registration.json`，每次实际任务运行结束会刷新该登记，也可手动运行 `scripts/check-sync-task.ps1 -WriteRegistration`。运行 `scripts/check-sync-task.ps1` 可复核每日配置、间隔和下次触发时间。任务忽略重叠实例、单轮最长 55 分钟，允许开机后补触发；协调器还在锁内检查实际启动间隔，不满 60 分钟则零请求跳过并记录 `minimum-interval`，实际启动记录保存在 `.scratch/scheduled-sync/last-start.json`，不应随日常日志清理删除。补触发按实际启动时段选择批次。日志位于 `.scratch/scheduled-sync/`；`-PlanOnly` 检查参数，`-VerifyConnection` 验证网络与凭据，`-InteractiveOnly` 适用于只在登录期间运行的环境。

长期采集优先使用环境变量 `GITHUB_TOKEN`，未设置时也会尝试现有 `gh auth token`；凭据不写入快照或日志。GitHub 未认证 REST 通常只有 60 次/小时，个人 Token 通常为 5000 次/小时；GitHub Actions 内置 Token 通常为每仓库 1000 次/小时，以实际响应头为准。[官方限额说明](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)

`.github/workflows/sync-data.yml` 配置每两小时分批采集（每轮最多 750 个已有仓库，总请求预算 800，另受 API 剩余额度约束）。采集数据不再提交进 Git 仓库：每轮下载上一轮滚动 artifact `github-data-latest`，将包内三个 JSON 恢复到 `src/data` 并校验；采集结束后再次验证文件完整性，以同名 artifact 发布（保留 30 天）。artifact 同时携带 `src/data/data-manifest.json`（三个 JSON 的字节数与 sha256）：恢复和发布前都按清单逐文件校验，任一文件被截断、替换或遗漏都会失败并给出文件与期望/实际摘要；没有清单的旧 artifact 仍按原规则只做结构校验。即使采集步骤失败，也保存校验通过的历史与状态，工作流仍报告失败；损坏或缺失文件不发布。仓库不再承担大体积 JSON 的合并与膨胀。浏览器不会把 API 结果自动写回磁盘文件；本机数据以本地采集为准。

**SQLite 主存储（可选，Node 22.13+）**：设置 `GITHUB_PULSE_STORE=sqlite` 后，采集器以 `src/data/pulse.db` 为主工作存储。每次运行只打开一次（打开失败只告警并退回 JSON 模式），数据库非空时直接从库中载入三个数据集，空库时才读 JSON 并冷启动导入一次；之后每个原有写盘点（官方历史刷新、候选探测、可续跑检查点、收尾发布）都双写：先原子替换 JSON，再按数据集事务保存 SQLite（一次事务只替换该数据集的行，其他数据集不受影响）。任一数据库写入失败只告警一次并在本轮剩余时间退回 JSON 模式，绝不影响采集结果；轮次结束只做逐字节核对，不再用 JSON 重新导入数据库，避免旧 JSON 覆盖更新的数据。本地历史补齐（`npm run sync:fill` 与八轮协调器）在启用时同样双写官方历史，避免下一轮从数据库读回旧值。`npm run store import|export|verify|stats` 可手动回填、还原、校验；数据库已 gitignore，删除后可从 JSON 重建。浏览器、静态服务与 Actions artifact 仍只读 JSON。未设置该变量时行为不变，Node 20 也照常工作；从纯 JSON 模式切换到主存储前可先运行 `npm run store import`，确保数据库与 JSON 对齐（数据库非空时以数据库为准）。

**首屏预计算与分级精简加载**：`npm run precompute` 复用浏览器同一份装配函数（`assembleSnapshot`），把结果裁剪成页面实际读取的字段，写出 `src/data/precomputed.json`（榜单、指标、分类、业务观察；已 gitignore，本地服务按白名单提供）与 `src/data/directory.json`（全部可用工程 + 派生字段）。此外按页面目录顺序（共同截止日的 7 日新增 → 总 Stars → `fullName`）把目录切成每块 800 个工程的 `src/data/directory/index.json` + `chunk-000.json`、`chunk-001.json`…（同样已 gitignore）。索引记录 `schemaVersion`、`generatedAt`、`windowEnd`、`total`、`chunkSize`、`projectFields` 与 `chunks[{path,count,first,last}]`，块内对象与 `directory.json` 完全一致，页面按索引拼接即可得到全局目录顺序。页面启动时先读 `precomputed.json` 渲染首屏，再按可用性逐级回退：本地 API 可用时进入**服务端精简模式**（只请求 `/api/boards` + `/api/directory`）；纯静态部署进入**静态分块精简模式**（static-lite，只取目录索引 + 当前页所需块，翻页按需取块，首屏后后台低并发补齐其余块供搜索/领域筛选使用；**筛选只作用于目录**，榜单、业务面板与指标仍是全局预计算视图）；索引或块缺失、过期、损坏时回退**目录文件精简模式**（下载约 16.7 MB 的 `directory.json`）；两者都不可用才回退 45 MB 全量 JSON。点击“刷新数据”始终进入完整模式（实时采样与历史合并）。页面只使用新鲜度合格的预计算与索引（生成不超过 6 小时、统计日界不超过 2 天），否则跳过并等待全量数据。真实数据上 `precomputed.json` 约 552 KB、`directory.json` 约 16.7 MB（11401 个工程），按块后首屏只取约 1.2 MB 的第一块；生成约 2.5 秒，榜单与浏览器现算结果逐项一致（测试覆盖）。本机八轮计划任务在每轮采集结束后自动重建，失败只写 `.scratch/scheduled-sync/precompute-error.log`，不影响采集结果。静态部署需要同时发布 `src/data/precomputed.json`、`src/data/directory.json` 与 `src/data/directory/`（索引 + 块）；只发布前两者时页面仍可工作，但会退化为目录文件精简模式。

## 验证

```bash
npm test
# CI / 干净检出专用：生成确定性的 fixture 数据（不访问 GitHub API）
node scripts/ci-fixtures.mjs
# 真实无头 Chrome 验收（默认自动选择空闲端口，需要本机 Chrome/Edge/Chromium）
npm run browser:check
```

`npm test` 在 `.github/workflows/test.yml` 中于 Linux 与 Windows 的 Node 20 / 22 / 24 上运行，测试不需要安装任何依赖。真实浏览器验收由 `.github/workflows/e2e.yml` 在 ubuntu-latest 的干净检出上执行：`node scripts/ci-fixtures.mjs` 先写出确定性的 8 个样例工程、本地 Star 历史与官方周历史，再调用真实的 `src/data/precompute.mjs` 生成 `precomputed.json`、`directory.json` 与 `src/data/directory/`（索引 + 块；所有日期相对同一个 `now`，同一输入的产物逐字节一致），随后 `npm run browser:check` 使用 runner 自带的 Chrome 检查预计算首屏、服务端精简目录、**静态分块精简模式**与回退加载，并把 `.scratch/browser-check` 的报告与截图作为 artifact 上传。静态分块场景会屏蔽 `/api/*`，断言页面进入 `static-lite`、目录行数取自索引 `total`，且没有请求 `directory.json` 或 `github-snapshot.json`；本地还没重建目录索引时该场景在报告中标记为跳过（CI fixture 总会生成索引）。fixture 生成器只用于 CI：既有快照超过 1 MB 时必须显式加 `--force`，`--root <目录>` 可写入临时副本。平时仍可在本机直接运行 `npm run browser:check`。SQLite 主存储与按数据集写入的测试需要 Node 22.13+，旧版本上自动跳过，其余测试不受影响；清单、artifact 校验与采集器双写测试不依赖数据库版本。

回归测试覆盖精确 UTC 基线、同日/跨日、负净增、缺失字段、加权分类与版本迁移、分类排序、Top10/Top30、真实曲线、API 分页/限额/失败、公开性、续跑和原子保存。

## 文件

- `src/data/github-snapshot.json`：采样仓库、原始计数、元数据、逐仓库时间和采集覆盖说明。本地生成，不纳入 Git 跟踪。
- `src/data/star-history.json`：每个仓库每个 UTC 日期的最后成功 Stars 样本；采集器保留约 45 天。本地生成，不纳入 Git 跟踪。
- `src/data/star-activity.js` / `star-activity.json`：GitHub 官方日新增历史、聚合、缓存与限额回退。JSON 为本地生成，不纳入 Git 跟踪。
- `src/data/history.js`：日采样净增与曲线。
- `src/data/github-data.js`：分类、聚合、API 映射、榜单筛选与可选翻译。
- `src/data/repository-state.js`：稳定身份去重、字段合并和改名历史迁移，供页面与采集器共用。
- `scripts/sync-github-data.mjs`：持久化采集。
- `scripts/fill-star-history.mjs`：按当期周/月榜缺口连续补齐历史，新统计日不受旧缓存两小时 TTL 阻挡。
- `scripts/sync-scheduled.mjs`：协调本机八轮任务的历史补齐、元数据采集与新候选补齐，共享请求与时间预算。
- `scripts/validate-data-artifact.mjs`：恢复与发布时校验三类 JSON，允许保留失败批次的有效进度。
- `scripts/serve.mjs`：仅提供页面需要的静态文件，隐藏目录、凭据和脚本不可通过网页读取；为静态资源提供 ETag / Last-Modified，条件请求返回 304。
- `scripts/prune-run-logs.mjs`：运行日志与覆盖日志备份的保留策略（最近 200 轮 / 14 天，覆盖备份上限 64 MB），计划任务每轮调用。
- `src/data/pulse-store.mjs`、`scripts/pulse-store.mjs`：三个 JSON 数据集与 SQLite 主存储之间的导入 / 导出 / 逐字节校验，以及采集器使用的按数据集事务写入（`saveSnapshot` / `saveHistory` / `saveActivity`）与 `loadDatasets`；`npm run store` 是命令行入口。
- `scripts/manifest.mjs`、`src/data/data-manifest.json`：数据清单（`schemaVersion: 1`，固定顺序记录三个 JSON 的 `bytes` 与 `sha256`）；`npm run manifest` 打印清单，`--write` 写入文件，采集器每轮非 dry 结束后自动刷新，artifact 恢复/发布时按清单校验。清单文件已 gitignore。
- `src/data/precompute.mjs`、`scripts/precompute.mjs`：首屏预计算，把采集数据装配成只含榜单、指标、分类与业务观察的紧凑文件 `src/data/precomputed.json`、供精简模式使用的 `src/data/directory.json`（可用工程 + 派生字段），以及静态分块模式使用的 `src/data/directory/index.json` + `chunk-xxx.json`（每块 800 个工程，按页面目录顺序切块）；`npm run precompute` 生成，`--dry-run` 只计算不写文件。
- `serve.mjs` 另提供只读目录分页 API `GET /api/directory?page=&pageSize=&category=&query=`（与页面同一套排序/筛选，供精简模式按页取数），并按固定命名白名单提供 `src/data/directory/index.json` 与 `chunk-xxx.json`。
- `scripts/status.mjs`：运行状态汇总（采集时间、覆盖率、预计算/目录年龄与体积、调度任务、健康原因）；`npm run status` 打印，`npm run status -- --write` 写入 `src/data/status.json`（本机八轮任务采集后自动刷新，本地服务按白名单提供）。
- `scripts/browser-check.mjs`：零依赖真实浏览器验收（启动本地服务与无头 Chrome，用 CDP 检查预计算首屏、服务端精简、静态分块精简与回退；静态分块场景屏蔽 `/api/*` 并断言不请求 `directory.json`/全量 JSON 且目录来自索引与块），`npm run browser:check`；默认自动选择空闲端口，`--port` / `--debug-port` 可显式指定，CI 下自动补充无沙箱参数。
- `scripts/ci-fixtures.mjs`：CI 专用 fixture 生成器。在干净检出上写出确定性的 `github-snapshot.json` / `star-history.json` / `star-activity.json`，再调用真实预计算生成 `precomputed.json` / `directory.json` 与 `directory/index.json` / `directory/chunk-xxx.json`；拒绝覆盖超过 1 MB 的真实快照（除非显式 `--force`），支持 `--root <目录>` 写入临时副本，并输出 JSON 摘要。
- `.github/workflows/e2e.yml`：在 ubuntu-latest 上运行上述 fixture 生成（含目录索引与块）与 `npm run browser:check`，把 `.scratch/browser-check` 的报告和截图保存为 artifact（保留 7 天）。
- `DATA_SOURCE_AUDIT.md`：修复前的审计记录；当前行为以本 README 和实现为准。

任务配置集中在 `scripts/sync-task-config.psd1`。安装器将新版任务放入专用目录，停用根目录旧任务，入口要求 `-ScheduleRevision v2`。旧任务或旧 XML 即使被重新启用，也会被入口拦截，并写入 `.scratch/scheduled-sync/retired-entry.jsonl`。新版健康检查还要求时段完全匹配、S4U 登录方式和正确入口标识；`-InteractiveOnly` 仅用于明确不需要注销运行的环境。

容量预检按既定每窗口 4600 次的维护计划计算；临时缩小某一轮请求预算不会把维护容量误算成更小的样本上限，实际新增接纳仍受该轮有效请求预算约束。Windows 短暂占用目标 JSON 时，原子替换有限重试，期间保留原有效文件；持续或非暂时性写入错误仍会失败，不会先删除目标文件来强行覆盖。
