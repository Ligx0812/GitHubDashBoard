import { classifyRepositoryDetails } from '../src/data/classification.js';
import { extractReadmeFacts } from '../src/data/readme-summary.js';

// Short descriptions and README prose have different failure modes. Keep
// these extra signals local to README analysis; don't change the V3 catalog.
const SPECIFIC = {
  ai: /\b(?:mllms?|diffusion architecture|airl|text to video|rlhf|ragflow|llm rl|rl (?:system|training)|face recognition|model training pipeline|world action models?|self.play reasoning|language modeling|text generation|model (?:weights|architecture|checkpoints?)|(?:turn detection|translation|decision|spoken dialogue|generative|reasoning|pretrained|vision|speech|video generation|speech to speech) models?|reinforcement learning|visual generation|visual tokenizer|open vocabulary|talking faces?|vision language|image synthesis|attention mechanism|diffusion transformer|trained (?:on|with)|ai skills?|coding agents?)\b|ai 编程助手|视频数字人|模型架构|模型权重|预训练|参数量|模型训练|模型基于|智能体技能/i,
  'developer-tools': /\b(?:toolchains?|type checker|dependently.typed|program verification|verification of .{0,24}programs|build and release system|cargo projects?|local development|git (?:repositories|server|hosting)|rpc framework|remote procedure calls?|programming languages?|compilers?|sdk for developers|terminal user interface|code completion|test runner|developer experience)\b|编程工具|开发者项目精选|代码补全|编译工具|程序验证/i,
  systems: /\b(?:lidar|wifi firmware|inverse kinematics|mujoco|windows (?:10|11) (?:iso|images?)|tensor processing units?|nvme ssd|linux desktop|windows .{0,10}compatibility|boot manager|embedded devices?|3d printers?|custom rom|window manager|pc cleanup|microcontrollers?|system optimization|display driver|driver for|control (?:the |your )?hardware)\b|系统重装|重装系统|系统清理|清理工具|磁盘空间|窗口管理|单片机|固件|系统优化/i,
  productivity: /\b(?:file transfer|send (?:a )?files?|airdrop|qr codes?|inventory.{0,25}(?:checkout|management)|checkout.{0,25}inventory|flight history|workspace organizer|desktop app for .{0,16}work|(?:xe)?latex (?:editor|typesetting))\b|朋友圈|输入方案|五笔|发票管理|库存管理|排版工程|清单管理|传输文件/i,
  web: /\b(?:full.stack (?:web |app )?template|laravel applications?|website builder|ui framework|component librar(?:y|ies)|landing pages?|browser add.on|css framework|web server framework|html components?)\b|网页模板|用户脚本|前端框架/i,
  creative: /\b(?:typefaces?|vfx|webgl renderer|image upscal\w*|upscale svg\w*|monospace (?:font |type )?family|font family|procedural (?:tree|texture)|3d scenes?|character creator|3d avatar|vector drawing|design assets|image manipulation|voxel|pixel art)\b|短剧剧本|字体家族|字形|美术创作|像素画/i,
  knowledge: /\b(?:formalization|formalisation|theorem proving|lean ?4|elementary (?:school|years)|lecture notes|learning materials?|programming challenge|solutions? to .{0,20}exercises?|textbook|curriculum|competitive programming)\b|数学证明|形式化证明|参考资料|学术论文|课程作业|练习题/i,
  gaming: /\b(?:rpg|console games?|pok[eé]mon|zelda|save files?|dlc|multiplayer|game mods?|gameplay|gamepad|игр[аыеу]|игровой|videojuegos?)\b|游戏|联机工具|游戏手柄|阴阳师/i,
  security: /\b(?:block malware|malware protection|binary unpacker|unpacker for|program analysis|vulnerability assessment)\b|渗透测试|安全检测/i,
  media: /\b(?:media libraries|video playback|music collection|screenplay|audio looper)\b|媒体库|影片|在线播放|短视频/i,
  data: /\b(?:data sets?|data collection|data dashboard|data explorer|sql queries|data processing)\b|数据标注|数据汇总|数据查询/i,
  infra: /\b(?:dns servers?|micro ?vm|immortalwrt|shadowrocket|ssh tunnels?|internet proxy|network traffic|proxy client|load balancing|vps management|object storage)\b|代理客户端|代理工具|节点管理|网络测速|住宅 ip|中转服务|优选 ?ip/i,
};

const BOILERPLATE = /^(?:(?:the )?logo (?:is|by)|icons? by|copyright|all rights reserved|sponsored by|note[:：]|by [a-z]+ [a-z]+,|research preview|important update|release notes|(?:join|follow|visit|support) (?:us|our|the)|status[: ]|license\b|check out|read more|for (?:more|detailed)|click here|star history|欢迎加群|交流群|点个星|特别感谢|免责声明)/i;
function clean(text) {
  if (!text || /^(?:[\w.-]+\/)*readme\.\w+$|^终端\s+v?[.\d]+$/i.test(text) || BOILERPLATE.test(text) || text.split(/[·|•]/).length >= 3) return '';
  return text.replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b(?:no|without|does not require) (?:a |an )?(?:back.end )?(?:database|docker|server|cloud|ai|dependencies)\b/gi, '')
    .replace(/\b(?:discord server|telegram group|youtube demo|github stars?|star history)\b/gi, '')
    .replace(/\b(?:readme|contributing)\.md\b/gi, '').trim();
}

function scoresFor(text) {
  const { scores } = classifyRepositoryDetails({ description: text });
  for (const [id, pattern] of Object.entries(SPECIFIC)) {
    if (pattern.test(text)) scores[id] = Math.max(scores[id], 8);
  }
  if (/\bcheckout\b/i.test(text) && /\b(?:products|inventory)\b/i.test(text)) {
    scores.productivity = 9;
    scores.finance = 0;
  }
  if (/\blinux distribution\b/i.test(text)) scores.systems = 11;
  return scores;
}

// Prefer the introduction. A framework in an installation snippet or a
// single incidental word in a feature list is insufficient on its own.
export function classifyReadme(markdown, name = '') {
  const facts = extractReadmeFacts(markdown, { name, includeOverview: true });
  const overview = [...new Set([facts.purpose, ...(facts.overview || [])].map(clean).filter(Boolean))];
  const lead = scoresFor(overview[0] || clean(facts.opening));
  const title = scoresFor(clean(facts.title));
  const intro = scoresFor(overview.slice(1).join(' ').slice(0, 720));
  const features = scoresFor([...facts.features, ...facts.scenarios].map(clean).join(' '));
  const ranked = [];
  for (const [id, first] of Object.entries(lead)) {
    const rest = intro[id], detail = features[id];
    if (first < 4 && rest < 4 && detail < 5 && title[id] < 4) continue;
    const score = (first >= 4 ? first + (first >= 8 ? 7 : 3) : 0) + (rest >= 4 ? rest : 0)
      + (detail >= 4 ? Math.min(detail, 6) : 0) + (title[id] >= 4 ? Math.min(7, title[id]) : 0);
    ranked.push({ id, score, first });
  }
  ranked.sort((a, b) => b.score - a.score || b.first - a.first);
  const [best, second] = ranked;
  if (!best || (best.score === second?.score && best.first === second.first)) return null;
  return {
    category: best.id,
    tags: ranked.slice(1).filter(item => item.score >= 5 && item.score >= best.score * 0.4).slice(0, 3).map(item => item.id),
  };
}
