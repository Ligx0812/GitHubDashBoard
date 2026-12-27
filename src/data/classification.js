/** Dashboard categories are weighted local rules, not GitHub's classifications. */
export const CATEGORY_VERSION = 3;
export const CATEGORY_META = [
  { id: 'ai', label: 'AI & 机器学习', color: '#8b5cf6' },
  { id: 'developer-tools', label: '开发者工具', color: '#22d3ee' },
  { id: 'web', label: 'Web & 前端', color: '#3b82f6' },
  { id: 'infra', label: '基础设施', color: '#f59e0b' },
  { id: 'data', label: '数据与分析', color: '#10b981' },
  { id: 'mobile', label: '移动开发', color: '#ec4899' },
  { id: 'security', label: '安全', color: '#ef4444' },
  { id: 'productivity', label: '效率工具', color: '#f97316' },
  { id: 'creative', label: '创意与设计', color: '#e879f9' },
  { id: 'knowledge', label: '知识与学习', color: '#a3e635' },
  { id: 'gaming', label: '游戏与模组', color: '#c084fc' },
  { id: 'systems', label: '系统与硬件', color: '#2dd4bf' },
  { id: 'media', label: '影音与媒体', color: '#fb7185' },
  { id: 'finance', label: '金融与交易', color: '#eab308' },
  { id: 'uncategorized', label: '未分类', color: '#94a3b8' },
];

// Compile once. Token boundaries keep short English terms (AI, ML, etc.)
// out of unrelated words. Chinese phrases do not need space delimiters.
function domainTerms(words, phrases) {
  const join = patterns => patterns.map(pattern => pattern.source).join('|');
  return new RegExp('\\b(?:' + join(words) + ')\\b|' + join(phrases), 'g');
}

// Purpose identifies the product itself. Terms describe its field. Context
// (platforms, integrations, implementation choices) carries less weight.
const RULES = {
  ai: {
    purpose: /\b(?:coding agents?|ai agents?|ai agenc(?:y|ies)|ai skills?|ai assistants?|agent frameworks?|agent operating system|open ?sora|coding (?:assistant|autopilot)|large language models?|(?:vision )?language models?|(?:machine|deep|reinforcement|self supervised) learning|computer vision|speech (?:recognition|to text|to speech)|text to (?:speech|image|video)|(?:image|video|music|audio|3d) (?:generation|(?:generative )?models?)|(?:world|foundation|diffusion|frontier) models?|neural networks?|open weights)\b|智能体框架|语言模型|人工智能|机器学习|深度学习|强化学习|语音识别|语音合成|文字识别|视频生成|图像生成|生成模型/,
    terms: domainTerms([
      /ai|artificial intelligence|ml|gen ?ai|aigc|llms?\w*|vlms?|gpts?\d*|chat ?gpt|transformers?|agents?/,
      /agentic|mcp|model context protocol|claude|anthropic|open ?ai|deep ?seek|qwen\d*|kimi|gemini|grok/,
      /chat ?glm|ollama|rag|embeddings?|vector search|diffusion|moe|prompts?|prompting|inference|fine ?tun\w*/,
      /post training|pre training|self supervision|generative models?|distillation|random forest|flash attention/,
      /sparse attention|(?:kolmogorov arnold|convolutional) networks?|style transfer|diffusion models?|deep learning/,
      /talking (?:head|face)|dictation|speech synthesis|nerf|depth estimation|text to music|question answering/,
      /large scale models?|large reasoning|arc agi|cvpr|neur ?ips|iclr|icml|eccv|iccv|py ?torch|tensor ?flow/,
      /hugging ?face|chat ?bots?|copilot|codex|comfy ?ui|llama\d*|mini ?cpm|open ?claw|open ?manus|mini ?max (?:h|m)\d+/,
      /lang ?chain|lang ?graph|pico ?claw|crewai|gemma\d*|open ?sora|vllm|multi ?modal|ocr|tts|asr|nlp|lo ?ra/,
      /rlhf|grpo|yolo\w*\d+|object detection|voice cloning|voice conversion|deepfake|generative ai/,
    ], [
      /大模型|智能体|多模态|模型推理|微调|提示词|文生图|换脸|目标检测|语音克隆|自然语言处理/,
      /随机森林|决策树|分类模型|神经网络|计算机视觉|语音转文字|音色克隆/,
    ]),
    context: /\b(?:deep ?mind|vibe coding|model training|semantic search|open models|question and answer|open weights)\b|模型训练|智能助手/,
  },
  'developer-tools': {
    purpose: /\b(?:code editor|text editor|code review|programming language|language server|compiler|debugger|ide|api client|http client|package(?: and project)? manager|terminal emulator|type checker|formal verification|developer ?tools?|dev ?tools|git client|test framework)\b|开发者工具|开发工具|代码编辑器|包管理器|编译器|编程语言|代码审查|调试器/,
    terms: domainTerms([
      /vim|neo ?vim|nvim|vs ?code|visual studio|intelli ?j|jet ?brains|lsp|formatter|linter|debugging|runtimes?/,
      /sdks?|code intelligence|git|git ?diff|diff viewer|shell prompt|profilers?|build tools?|bundler|devel(?:opment|oper) kit/,
      /unit testing|end to end testing|linters?|cli tools?|terminal|dotfiles|web ?assembly|wasm|llvm|decompilation/,
      /regex|regular expressions?|syntax highlighting|code generation|programming|jit|tui|gui framework/,
      /language bindings?|static typing|software development|developer experience|command line|coding tools?/,
      /debug tools?|dependencies|dependency manager/,
    ], [
      /开发套件|命令行|终端|程序员|脚手架|反编译|代码生成|调试工具|代码分析/,
    ]),
    context: /\b(?:cli|libraries|library|toolkit|framework|testing|test suite|benchmarks?|plugins?|extensions?|apis?|backend|coding|cursor|emacs|zsh|powershell|shell|compilation|executable|automation scripts?|open source tools?|native port of|software analysis|how (?:any )?software works|command line utilities|developer workflows)\b|开发框架|工具库|插件|扩展包|函数库|自动化测试/,
  },
  web: {
    purpose: /\b(?:web ?apps?|websites?|web ?pages?|web browsers?|(?:browser|chrome|firefox) extensions?|component librar(?:y|ies)|ui (?:kits?|components?)|web (?:development|framework)|static site|landing page|portfolio site|site generator|blogging)\b|前端|网页|浏览器扩展|浏览器插件|组件库|网站生成|个人网站/,
    terms: domainTerms([
      /front ?end|react(?: ?js)?|vue(?: ?js)?|svelte|next ?js|nuxt(?: ?js)?|css\d?|html5?|tailwind(?: ?css)?/,
      /angular|shadcn|web ?gpu|web ?gl|web ?design|web ?ui|github io|chrome extension|userscripts?|tampermonkey/,
      /blogs?|wordpress|web ?components?|web ?dev|vite|web ?sites?|bookmarklet|web ?view/,
    ], [
      /浏览器|网站|博客|油猴脚本|小程序/,
    ]),
    context: /\b(?:web|browser|chrome|chromium|firefox|ui|dashboard|web ?based|web ?server|http)\b|网址导航|站点/,
  },
  infra: {
    purpose: /\b(?:domain registration|kubernetes|k8s|devops|observability|infrastructure|reverse proxy|load balancer|virtual machines?|network monitoring|container runtime|ci cd|cloud native|cloud storage|container management)\b|基础设施|云原生|运维|内网穿透|反向代理|网络代理|负载均衡|虚拟机/,
    terms: domainTerms([
      /docker|terraform|monitoring|prometheus|grafana|containers?|virtualization|serverless|home ?lab|prox(?:y|ies)/,
      /dns|vmess|vless|trojan|shadow ?socks|wire ?guard|hysteria2?|mtproto|nginx|vps|open ?wrt|linux server/,
      /vpn|v2ray|xray core|mihomo|clash|sing box|networking|tunneling|tunnels?|bandwidth|routers?|firewall/,
      /cdn|tcp|udp|quic|deployment|cloudflare|aws|azure|nextcloud|datacenter|distributed systems?|load balancing/,
      /mesh network|proxmox|vm ?ware|hyper v|ssh|nas|ngrok|file hosting|alist|openlist|aliyunpan|baidupan/,
      /nameservers?|web hosting/,
    ], [
      /容器|网盘|代理服务器|服务器管理|部署|路由器|云服务|科学上网|网络监控|组网|节点订阅|网络加速/,
    ]),
    context: /\b(?:self ?hosted|cloud|servers?|network|hosting|domain names?|p2p|backup|protocol|distributed)\b|自托管|服务器|网络工具|备份/,
  },
  data: {
    purpose: /\b(?:databases?|database management|web (?:scraping|crawler|scraper)|data (?:analysis|engineering|science|visualization|pipeline|extraction|processing|analytics|warehouse)|vector index|search engine|business intelligence|sql engine|time series|dataframes?)\b|数据库|数据分析|数据科学|数据处理|数据采集|数据可视化|数据仓库|数据挖掘|爬虫|搜索引擎/,
    terms: domainTerms([
      /analytics|sql|spark|airflow|etl|warehouse|olap|pandas|crawlers?|scrapers?|scraping|crawling|data ?sets?/,
      /visuali[sz]ation|postgres(?:ql)?|postgre sql|my ?sql|sqlite|click ?house|redis|mongo ?db|duck ?db/,
      /orm|dbms|parquet|data lake|elastic ?search|kafka|apache arrow|gis|nearest neighbors?|faiss|geospatial/,
      /cartography|historical atlas|plotting|treemap|data structure|key value store|data engineer|big data/,
    ], [
      /数据集|可视化|数据源|数据抓取|采集器|数据看板|交互地图|词库|制图工具/,
    ]),
    context: /\b(?:data|charts?|statistics|csv|metrics|statistical analysis|indexing|json)\b|数据|统计分析/,
  },
  mobile: {
    purpose: /\b(?:react ?native|mobile (?:development|framework|apps?)|android apps?|ios apps?|android sdk|android auto|android tv|mobile sdk)\b|移动开发|移动应用|安卓应用|手机应用/,
    terms: domainTerms([
      /android|ios|i ?os|flutter|mobile|car ?play|iphone|ipad|ipad ?os|wear ?os|harmony ?os|apk|magisk|rootless/,
      /tweak|troll ?store|jailbreak|xposed|lsposed|lineage ?os|aosp|shizuku|zygisk|kernelsu|adb|termux|miui/,
      /hyper ?os/,
    ], [
      /安卓|手机|移动端|鸿蒙|越狱|刷机|平板/,
    ]),
    context: /\b(?:app ?store|google play|smartphones?|testflight|xcode|swift ?ui)\b/,
  },
  security: {
    purpose: /\b(?:authentication|password manager|penetration testing|cyber ?security|vulnerability scanner|security (?:research|scanner|testing|audits?)|threat intelligence|malware analysis|access control)\b|身份认证|密码管理|安全审计|网络安全|渗透测试|漏洞扫描/,
    terms: domainTerms([
      /security|vulnerabilit\w*|secrets?|credentials?|sast|dast|malware|threats?|exploits?|pentest\w*|osint/,
      /reverse engineer\w*|binary analysis|decompilers?|disassembler|ctf|static analysis|auth|oauth2?|sso/,
      /2fa|passkeys?|identity management|authorization|cryptography|encryption|antivirus|infosec|cve|ransomware/,
      /forensics|phishing|xss|firewalls?|red team|captcha|recaptcha|ad ?block\w*|tracking protection|anti cheat/,
      /passwords?/,
    ], [
      /漏洞|渗透|逆向|密钥|加密|反病毒|攻防|鉴权|身份验证|广告拦截|去广告|恶意软件/,
    ]),
    context: /\b(?:privacy|security scanners?|sandbox|anonymity|supply chain|data protection)\b|安全|隐私|防护/,
  },
  productivity: {
    purpose: /\b(?:note taking|markdown (?:notes?|editor)|knowledge (?:base|management)|file (?:manager|explorer|converter|sharing|transfer|search)|download manager|clipboard manager|pdf (?:reader|editor)|collaborative (?:documents?|editing)|document editor|word processor|microsoft word|task management|project management|todo list|email client|chat client|(?:mesh|group) chat|messaging app|account manager|communication platform|time track\w*|mind map|remote desktop|zip archiver|screen ?shots?|time management|collaboration tool|mouse remapping)\b|文件管理|文件传输|剪贴板|笔记软件|办公套件|协作文档|思维导图|待办事项|远程桌面|下载器|浏览器书签/,
    terms: domainTerms([
      /productivity|notes?|notebook|markdown|obsidian|notion|launcher|clipboard|converter|office|pdfs?|documents?/,
      /spreadsheet|power ?point|ppt|excel|e?mail|calendar|bookmarks?|todo|reminders?|pomodoro|scheduling/,
      /trackers?|downloaders?|torrents?|bit ?torrent|translation|translator|dictionary|hotkeys?|shortcuts?/,
      /screen ?shots?|file sync|file sharing|archiver|file store|7 zip|wysiwyg editor|whats ?app|dictation app/,
      /remap buttons|raycast|collaboration|messaging|messengers?|chatting|social network|wechat|telegram/,
      /discord|slack|rss|inbox|kanban|e ?commerce|invoicing|resume builder|crm|erp|accessibility/,
    ], [
      /工作流|笔记|桌面工具|办公|文档|表格|日历|翻译|词典|输入法|汉化包|邮箱|邮件|待办|快捷键/,
      /截图|书签|收藏夹|微信|下载工具|聊天|即时通讯|协作|电商|商城|网店|网购|购物|订单管理/,
      /任务管理|项目管理|阅读器|二维码|无障碍服务|自动化工具|点餐|输入工具|清单管理|备忘录|文件压缩/,
    ]),
    context: /\b(?:utility|utilities|workflows?|automation|desktop|organizer|organize|assistant|planner|tracker|keyboard shortcuts|chat|document viewer|desktop client|file conversion|downloads?|file sharing|sync)\b|效率|桌面|转换|演示|助手|下载|工具箱|同步工具|第三方客户端/,
  },
  creative: {
    purpose: /\b(?:design systems?|photo (?:editor|editing)|image (?:editing|editor|processing)|vector graphics|3d (?:graphics|modeling|reconstruction|rendering)|graphic design|motion graphics|graphics engine|rendering engine|ray tracing|drawing (?:app|tool)|pixel art)\b|图像处理|图像编辑|图片编辑|设计系统|三维重建|平面设计|绘图工具|设计工具/,
    terms: domainTerms([
      /art|designer|photos?|photography|animation|compositing|svg|cad|photoshop|illustrator|blender|illustration/,
      /drawing|paint\w*|sketch|icons?|fonts?|typography|images?|wallpapers?|canvas|render(?:ing|er|s)?|shaders?/,
      /glsl|vulkan|graphics|textures?|gaussian splatting|3d(?:gs|mm)?|digital human|figma|diagrams?|whiteboard/,
      /logo|ascii art|color palette|themes?|opengl|screenshot editor/,
    ], [
      /创意|动画|图像|图片|照片|绘画|绘图|画布|画板|壁纸|图标|字体|渲染|建模|配色|白板/,
      /图形学|流程图|美化|插画/,
    ]),
    context: /\b(?:design|visual effects|visuals|styling|vector|visualizer|2d|color|geometry)\b|设计|视觉效果/,
  },
  knowledge: {
    purpose: /\b(?:guides?|handbooks?|tutorials?|courses?|textbooks?|learning resources?|bootcamp|curso|cheat ?sheets?|curriculum|interview (?:questions|preparation)|awesome lists?|study (?:guide|notes)|lessons?|documentation site|learning path|learn (?:how|to)|from scratch tutorial)\b|教程|指南|全书|课程|学习资料|学习资源|学习路线|学习笔记|面试题|入门|实战教学|题库|备考|教科书|教材|资源汇总|动手学|从零开始学/,
    terms: domainTerms([
      /books?|education\w*|interviews?|awesome|roadmaps?|algorithms?|data structures|documentation|collection of/,
      /curated list|resources|teaching|flashcards?|anki|learning platform|e ?books?|exams?|study|practice/,
      /leetcode|dsa|language learning|math\w*|physics|wikipedia|encyclopedia|exercises?|syllabus|epub|reader/,
      /literature|research papers?|coding challenges|programming challenge|cookbooks?|recipes?|cooking|language lessons?/,
    ], [
      /阅读|面试|书单|算法|知识库|电子书|学习|考研|考试|科普|教育|题解|数学|刷题|论文|教材/,
      /单词|背诵|学术|英语|编程实践|开源合集|资料整理|资源合集|词汇|小说|课本|口算|食谱|菜谱/,
      /做饭|资源库|公开课/,
    ]),
    context: /\b(?:learn|docs|wiki|how to|walkthrough|explained|examples|coding challenges|write ?ups?|reading|reference guide|list of|tips (?:and|&) tricks|papers?|arxiv)\b|合集|清单|文献|讲解|资料|图解|手册/,
  },
  gaming: {
    purpose: /\b(?:games? (?:engines?|development|mods?|modding|tools?|overlay|launchers?|porting|saves?|servers?|cheats?)|video games?|mod (?:managers?|loaders?)|static recompilation|game saves?|gaming|minecraft|roblox|nintendo switch|game ?play|pc port|save editor|savegame|nsfw mod|multiplayer game|console emulator|(?:2d|3d) games?)\b|游戏引擎|游戏模组|游戏开发|游戏工具|游戏存档|游戏模拟器|游戏修改器|游戏启动器/,
    terms: domainTerms([
      /games?|game ?dev|gamepad|modding|modpacks?|mods|cheats?|trainer for|aimbot|speedrun\w*|recompilation/,
      /recomp|multiplayer|rpg|mmorpg|roguelike|godot|unreal engine|ue[45]|unity3d|steam(?:deck)?|play ?station/,
      /ps[1-5]|psp|xbox|nintendo|game ?boy|gba|snes|wii|retro ?arch|emulators?|arcade|gta[345]?|valorant/,
      /fortnite|genshin|honkai|mihoyo|pokemon|pokémon|osu|terraria|counter strike|cs2|dota2?|league of legends/,
      /palworld|star rail|bepinex|fabric mod|forge mod|wemod|chess|poker|solitaire|tetris|doom|skyrim|dragon quest/,
      /loot filter|npc|npcs|real time strategy|ds4|dual ?sense|dragon ball|fallout|grand theft auto|street fighter/,
      /game port|fivem|xinput|directx games|dlss|recompiled/,
    ], [
      /游戏|模组|手游|电竞|我的世界|原神|星穹铁道|崩坏|明日方舟|绝区零|宝可梦|英雄联盟|王者荣耀/,
      /鸣潮|宝可夢|金手指|麻将|象棋|围棋|联机存档|街机|塞尔达/,
    ]),
    context: /\b(?:unity|gamers?|esports?|retro gaming|gameplay|joystick|steamdeck)\b|模拟器|电竞/,
  },
  systems: {
    purpose: /\b(?:linux (?:kernel|distribution|distro)|kernel (?:module|driver)|(?:device|gpu) drivers?|embedded systems?|window managers?|desktop environment|system (?:monitor|optimizer|utilities|tools?)|task manager|process manager|menu bar|disk cleanup|drive cleanup|pc cleaner|mac cleaner|system cleaner|window switcher|home assistant|home automation|smart home|robotics|3d print\w*|custom firmware|microcontrollers?)\b|操作系统|系统监控|系统优化|系统清理|窗口管理|设备驱动|任务管理器|单片机|智能家居|嵌入式|硬件开发|机器人控制/,
    terms: domainTerms([
      /firmware|embedded|drivers?|kernel|bootloader|bootable|hardware|fpga|verilog|risc ?v|arm64|micro ?controllers?/,
      /pcb|gpio|esp(?:32\w*|8266)|arduino|raspberry ?pi|rpi|stm32\w*|sensors?|iot|robots?|robotic|ros2|drones?/,
      /radar|lidar|laser cutters?|odometry|thermostat|vehicle diagnostics|humanoid|hid|touchpad|trackpad/,
      /disk space|system tweaks|app ?cleaner|performance tuning|keyboard remapping|bluetooth|usb|zigbee/,
      /mqtt|battery|bios|uefi|wayland|hyprland|gnome|kde|nixos|arch linux|distro|window tiling|taskbar|dock/,
      /finder|uninstaller|alt tab|disk usage|filesystem|file system|overclocking|power management|fan control/,
      /system tray|window switchers?|keyboard firmware|mouse buttons?|linux os|windows on apple silicon/,
      /de?bloater|opencore|operating systems?|hard drive|radio chip|rgb lighting|noise cancellation|hackintosh/,
      /wsl2?|win32/,
    ], [
      /系统工具|系统管理|系统增强|硬件|固件|内核|驱动程序|树莓派|物联网|开发板|蓝牙|传感器/,
      /电路板|无人机|机械臂|桌面环境|任务栏|菜单栏|磁盘|开机启动|电池管理|鼠标|键盘映射|装机/,
      /软路由|硬盘|外设驱动|智能设备/,
    ]),
    context: /\b(?:apple silicon|x86|cpu|gpu|cuda|nvidia|peripherals?|printers?|keyboard|mouse|wifi|wifi6)\b|电脑|外设|键盘|显卡|系统设置/,
    platform: /\b(?:windows(?:10|11)?|win(?:10|11)|mac ?os|linux|mac|ubuntu|debian)\b/,
  },
  media: {
    purpose: /\b(?:(?:music|audio|media|video|podcast) (?:players?|streaming|servers?|downloaders?|editors?|editing|recorders?|production|playback|library)|screen record\w*|live streaming|streaming service|media center|internet radio|video conferencing|youtube downloader|digital audio workstation)\b|音乐播放|视频播放|播放器|视频剪辑|视频编辑|音频编辑|屏幕录制|音乐下载|视频下载|直播平台|影音中心|影视资源/,
    terms: domainTerms([
      /music|audio|videos?|streaming|streamer|podcasts?|songs?|lyrics|karaoke|internet radio|playlists?/,
      /midi|mp[34]|daw|ffmpeg|subtitles?|captions?|soundboard|sound effects|synthesizer|guitar|piano|movies?/,
      /films?|filmmaking|anime|iptv|tv|m3u8?|youtube|bilibili|spotify|tidal|netflix|jellyfin|plex|kodi|twitch/,
      /tiktok|vlc|mpv|yt dlp|lossless|web ?rtc|cap ?cut|videoeditor|opus ?clip|screen studio|codecs?|obs studio/,
    ], [
      /音乐|音频|视频|直播|字幕|影视|电影|电视剧|电视|播客|歌单|歌词|录音|录屏|音效|音源/,
      /剪辑|转码|哔哩哔哩|抖音|番剧|动漫|追剧|听歌|有声书|电台|白噪音|b ?站|影视剧/,
    ]),
    context: /\b(?:media|sound|screen capture|playback|voice|recordings?|multimedia|audio capture)\b|媒体|播放|音质|录制/,
  },
  finance: {
    purpose: /\b(?:(?:algorithmic|quantitative|stock|crypto|automated|high frequency) trading|trading (?:bots?|platforms?|engines?|strategies|systems?)|stock market|portfolio management|personal finance|market data|crypto wallets?|prediction markets?|financial (?:services|analysis|data|markets?))\b|量化交易|投资组合|股票分析|证券交易|自动交易|交易平台|交易策略|金融数据|个人理财/,
    terms: domainTerms([
      /finance|financial|trading|traders?|stocks?|forex|backtest\w*|investing|investments?|equities|futures trading/,
      /crypto ?currenc\w*|bitcoin|block ?chain|ethereum|solana|evm|defi|web3|dapps?|binance|polymarket|smart contracts?/,
      /wallets?|payments?|banking|budgeting|accounting|expenses?|bookkeeping|fintech|stripe|paypal/,
    ], [
      /股票|股市|炒股|选股|行情|期货|证券|量化投资|投资分析|理财|基金|回测|交易所|数字货币/,
      /加密货币|区块链|比特币|金融|钱包|支付|记账|财务|账单|预算管理/,
    ]),
    context: /\b(?:crypto|quant|portfolio tracker|marketplace payments|exchange rates?)\b|投资|交易|量化策略/,
  },
};

// Keep acronym plurals (LLMs, GPUs) intact while splitting MusicPlayer and
// HTTPClient. A boundary between topics prevents accidental multi-word phrases.
function normalize(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/([A-Z])([A-Z][a-z]{2,})/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[\s_.-]+/g, ' ')
    .trim().toLowerCase()
    .replace(/\b(?:ai assisted development|agent ready|mcp integration)\b/g, '');
}

function fieldScore(text, rule, purpose, term, context) {
  if (!text) return 0;
  const matches = text.match(rule.terms);
  const base = rule.purpose.test(text) ? purpose : matches ? term : 0;
  if (!base) return rule.context.test(text) ? context : rule.platform?.test(text) ? 1 : 0;
  return base + (matches ? Math.min(2, new Set(matches).size - 1) : 0);
}

export function classifyRepositoryDetails(repository = {}) {
  const topics = Array.isArray(repository.topics) ? repository.topics.map(normalize).join('|') : '';
  const description = normalize(repository.description);
  const name = normalize(repository.name || String(repository.fullName || repository.id || '').split('/').pop());
  const language = normalize(repository.language);
  const candidates = Object.entries(RULES).map(([id, rule]) => {
    const topicScore = fieldScore(topics, rule, 7, 5, 2);
    const descriptionScore = fieldScore(description, rule, 9, 4, 2);
    const nameScore = fieldScore(name, rule, 5, 3, 2);
    const evidence = topicScore + descriptionScore + nameScore;
    const languageBonus = evidence && language && language.match(rule.terms) ? 1 : 0;
    return { id, score: evidence + languageBonus, descriptionScore, topicScore };
  });
  const scores = Object.fromEntries(candidates.map(({ id, score }) => [id, score]));
  // Prefer a use case in the author's description over a tie on generic tags.
  candidates.sort((a, b) => b.score - a.score || b.descriptionScore - a.descriptionScore || b.topicScore - a.topicScore);
  const { id, score } = candidates[0];
  const category = score >= 2 ? id : 'uncategorized';
  const tags = candidates.slice(1).filter(item => item.score >= 3 && item.score >= score * 0.4)
    .slice(0, 3).map(item => item.id);
  return { category, tags, score, scores, version: CATEGORY_VERSION };
}

export function classifyRepository(repository = {}) {
  return classifyRepositoryDetails(repository).category;
}
