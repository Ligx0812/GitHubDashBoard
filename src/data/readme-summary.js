// 从公开 README 中摘取原文。只用章节和句子本身判断归属，不由项目名或技术栈推测功能。
const FEATURES = /^(?:(?:key|main|core|notable|major) )?(?:features?|highlights?|capabilities|functionality|what (?:.{1,32} does|you can do|can .{1,32} do)|what['’]s inside|the solution|(?:the )?(?:basic )?workflow|how it (?:works|fits together)|included|commands|reference$)\b|^(?:核心|主要|产品|项目|关键|特色)?(?:功能|特性|亮点|能力|特点|工作流程|工作原理)/i;
const SCENARIOS = /^(?:common |typical |example )?(?:use[ -]?cases?|scenarios?|applications?|target audience|who (?:is|it's|should)|when to use|built for|designed for|ideal for)\b|^(?:适用|应用|使用|典型|目标|适合)(?:场景|人群|用户|对象)|^谁适合/i;
const INTRO = /^(?:about|introduction|overview|what is|description|purpose|the (?:project|prompt))\b|^(?:项目|工程|产品|工具)?(?:简介|介绍|概述|用途|是什么)/i;
const AUDIENCE = /^(?:(?:it(?:'s| is) )?(?:designed|built|made|intended|ideal|perfect|suited|useful) for|for (?!example\b|more\b|details\b|installation\b))\b|^(?:适合|适用于|面向|专为|特别适合|可用于)/i;
const ACTION = /^(?:(?:[\w.-]+|this (?:tool|project)) )?(?:supports?|provides?|offers?|includes?|lets you|allows you to|you can|it can|remembers?|converts?|register|connects?|import|export|create|manage|search|is built on|works? with)\b|^(?:支持|提供|内置|可以|可将|能够|主要包括)/i;
const SKIP = /^(?:installation|install(?:ing)?|setup|quick ?start|getting started|table of contents|roadmap|usage|development|contribut\w*|licen[cs]e|sponsors?|prerequisites?|requirements?|build(?:ing)?|changelog|faq)\b|^(?:安装|开始使用|快速|目录|环境要求|部署|配置|示例|更新日志|路线图|计划|参与贡献|致谢|许可证)/i;
const NOISE = /^(?:https?:|\$|\[!|npm |npx |pnpm |yarn |pip |brew |cargo |git clone|docker (?:run|pull)|curl |wget |sudo |go install|install\b|click here|read (?:the )?docs|see (?:the )?|for more|follow us|join (?:us|our)|give (?:us|this)|star (?:us|this)|welcome to|try (?:it|now)|coming soon|todo\b|documentation\b|english\b|中文[版文]?\s*[|·]|欢迎|点击|安装|快速开始|更多详情|敬请期待|敬请关注|如果你喜欢|给我们|加入我们)/i;

function plain(line) {
  return line.replace(/!\[[^\[\]]*\](?:\([^)]*\)|\[[^\]]*\])?/g, '')
    .replace(/\[([^\[\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<\/?[a-z][^<>]*>/gi, '').replace(/\*\*|__|~~|`/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}$]+/u, '').trim();
}

function section(text) {
  if (FEATURES.test(text)) return 'features';
  if (SCENARIOS.test(text)) return 'scenarios';
  if (INTRO.test(text)) return 'purpose';
  return '';
}

function concise(sentence, max) {
  if (sentence.length <= max) return sentence;
  const part = Array.from(sentence).slice(0, max).join('');
  const end = Math.max(...[',', '，', ';', '；', ' — ', ' - ', '. ', ': '].map(mark => part.lastIndexOf(mark)));
  return end >= max / 3 ? part.slice(0, end) : part.replace(/\s+\S*$/, '').trimEnd() + '…';
}

// 控制单行、总量及输出长度。这里只处理常见 Markdown 结构，不求值、不渲染外部 HTML。
export function extractReadmeFacts(markdown, { name = '', includeOverview = false } = {}) {
  const facts = { purpose: '', features: [], scenarios: [] };
  if (typeof markdown !== 'string') return facts;
  const lines = markdown.slice(0, 65536).replace(/\r\n?/g, '\n').replace(/^\uFEFF?---\n[\s\S]*?\n---\s*\n/, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<img\b[^<>]*>/gi, '')
    .replace(/<(script|style|pre|svg|picture)\b[^<>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/<h([1-6])\b[^<>]*>/gi, (_, n) => '\n' + '#'.repeat(Number(n)) + ' ')
    .replace(/<summary>/gi, '\n## ').replace(/<\/summary>/gi, '\n')
    .replace(/<\/tr>/gi, '\n').replace(/<\/td>/gi, '|')
    .replace(/<\/(?:h[1-6]|p|li)>|<br\s*\/?>/gi, '\n').replace(/<li\b[^<>]*>/gi, '\n- ')
    .split('\n');
  const candidates = { purpose: [], features: [], scenarios: [] };
  let mode = 'purpose', level = 0, skipped = 0, fence = '', paragraph = '', column = 1;

  function add(type, text, priority = 0) {
    if (!type || !text || NOISE.test(text) || !/\p{L}/u.test(text) || text.toLowerCase() === name?.toLowerCase()) return;
    const min = /\p{Script=Han}/u.test(text) ? (type === 'purpose' ? 4 : 2) : (type === 'purpose' ? 10 : 3);
    if (text.length < min || /^(?:(?:fast|simple|easy to use|powerful|lightweight|free|open source|快速|简单|高效|易用|强大)(?: and |[,、，] ?)?)+[.!！。 ]*$/i.test(text)) return;
    if (type === 'purpose' && /^(?:he |she |it works\.|and yet|benchmarked|language:|.*&middot;|[\w-]+ v?\d[.\d]*:)|\d+%/i.test(text)) return;
    candidates[type].push({ text: concise(text, type === 'purpose' ? 180 : 90), priority });
  }

  function flush() {
    const sentences = paragraph.split(/(?<=[。！？])|(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
    const repositoryNote = paragraph.includes('.md') && sentences.find(s => /\b(?:this repo(?:sitory)?|this project)\b/i.test(s));
    paragraph = '';
    for (const sentence of sentences) {
      if (/^use it (?:with|through|when|to|for|on) /i.test(sentence)) { add('scenarios', sentence); continue; }
      if (mode !== 'purpose') { add(mode, sentence); continue; }
      // 只拆分明确的受众修饰语，保留 “tool for converting files” 之类用途表述。
      const prefix = sentence.match(/^((?:面向|专为)[^的，。]{2,28})的(.{4,})$/);
      const split = sentence.search(/,? (?:(?:designed|built|intended) for |for (?:use (?:with|in|by) |(?:your )?(?:[\w-]+ ){0,2}(?:developers|analysts|engineers|teams|users|agents)(?=[.,!]|$)))/i);
      if (prefix) {
        add('purpose', prefix[2]);
        add('scenarios', prefix[1]);
      } else if (split >= 10) {
        add('purpose', sentence.slice(0, split));
        add('scenarios', sentence.slice(split).replace(/^,? /, '').split(/, (?:built|based|powered) /i)[0]);
      } else if (AUDIENCE.test(sentence) || /^(?:run it on|.{1,40} (?:are|is) specialized for) /i.test(sentence)) add('scenarios', sentence);
      else if (ACTION.test(sentence) && candidates.purpose.length && !sentence.endsWith(':')) add('features', sentence);
      else if (!sentence.endsWith(':')) {
        const overview = sentence.split(/: \S+\/\S+\.md\b/i)[0];
        add('purpose', overview !== sentence && repositoryNote && repositoryNote !== sentence ? overview + '. ' + repositoryNote : overview);
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].slice(0, 2048);
    const marker = raw.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) { if (marker?.startsWith(fence)) fence = ''; continue; }
    if (marker) { flush(); fence = marker; continue; }
    if (!raw.trim() || /^(?: {4}|\t|\s*(?:>|\[.+?\]:|[-=_]{3,}$|https?:\/\/|[-+*] +\[ \]))/.test(raw)) { flush(); continue; }
    const line = raw.trim();
    const heading = line.match(/^(#{1,6})\s+/)?.[1].length ||
      (/^(?:===+|---+)\s*$/.test(lines[i + 1]) ? (lines[i + 1][0] === '=' ? 1 : 2) : 0);
    const list = /^(?:[-+*]|\d+[.)])\s+/.test(line);
    const text = plain(line.replace(/^(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, ''));
    if (!text || /^(?:\[[^\]]*\]\([^)]+\)[ ·|]*)+$/.test(line.replace(/^(?:[-+*]|\d+[.)])\s+|\*\*/g, ''))) { flush(); continue; }
    const label = text.match(/^([^:：]{2,32})[:：]\s*(.*)$/);
    const inline = label && section(label[1]);
    const bare = /^(?:features|use cases|highlights|overview|功能|主要功能|核心功能|适用场景|使用场景|项目简介)$/i.test(text);
    // 安装、用法等章节下的子标题可能描述依赖或第三方产品，而非这个仓库。
    if (skipped && (!heading || heading > skipped)) continue;
    if (heading || bare || inline) {
      flush();
      if (inline && label[2]) { add(inline, label[2], 2); continue; }
      const kind = section(text);
      skipped = SKIP.test(text) ? heading : 0;
      if (skipped) { mode = ''; continue; }
      if (includeOverview && !facts.title && heading === 1 && !kind && text.toLowerCase() !== name?.toLowerCase()) {
        facts.title = concise(text, 160);
      }
      if (AUDIENCE.test(text) && !kind) { add('scenarios', text, 1); mode = ''; continue; }
      if (!kind && heading > level && (mode === 'features' || mode === 'scenarios')) {
        add(mode, text, 1);
      } else {
        level = heading || 2;
        mode = kind || (level === 1 ? 'purpose' : '');
        if (level === 1 && !kind && /\s+[—–-]\s+|[:：]/.test(text)) add('purpose', text.split(/\s+[—–-]\s+|[:：]\s*/).at(-1), -1);
      }
      continue;
    }
    if (!mode && !list && /^[\w.-]+ (?:supports|includes|offers|provides)\b/i.test(text)) mode = 'features';
    if (!mode) {
      // Some projects put their introduction below a custom second-level
      // title. Only retain opening prose, never nested installation sections.
      if (includeOverview && !facts.opening && !candidates.purpose.length && i < 60 && !list
          && !NOISE.test(text) && !line.includes('|') && text.length >= 32) {
        facts.opening = concise(text, 240);
      }
      if (!candidates.purpose.length && !list && /^.{1,50} is (?:an?|the) .{10,}/i.test(text)) add('purpose', text.split(/\. /)[0]);
      continue;
    }
    // 格式、平台等短枚举连同前面的谓语一起翻译，避免孤立的 PDF / Word / HTML。
    if (/(?:supports?|formats?|支持|格式).{0,60}[:：]$/i.test(text)) {
      const values = [];
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      while (/^\s*[-+*] +.{1,20}$/.test(lines[j])) values.push(plain(lines[j++]));
      if (values.length >= 2) {
        flush();
        add('features', text + ' ' + values.join(/\p{Script=Han}/u.test(text) ? '、' : ', '), 2);
        i = j - 1;
        continue;
      }
    }
    if (line.includes('|')) {
      flush();
      const cells = line.replace(/\\\|/g, '/').split('|').map(plain).filter(Boolean);
      if (/^\s*\|?\s*:?-{2,}:?\s*\|/.test(lines[i + 1])) {
        mode = section(cells[0] || '') || mode;
        column = /description|what it|说明|描述/i.test(cells[2]) ? 2 : 1;
      } else if (mode !== 'purpose' && cells.length) {
        const description = cells[column] || '';
        const command = /^\|?\s*`?\//.test(line);
        const value = command ? description : [cells[0], description].filter(Boolean).join(' — ');
        add(mode, value, command && /\[|only:/i.test(line) ? 0 : 1);
      }
    } else if (list) {
      flush();
      const priority = mode !== 'purpose' ? 2 : text.length > 20 ? 0 : -1;
      add(AUDIENCE.test(text) ? 'scenarios' : mode === 'purpose' ? 'features' : mode, text, priority);
    } else if (!NOISE.test(text)) {
      paragraph += (paragraph ? ' ' : '') + text;
    }
  }
  flush();

  // Classification can use more than the first sentence, which is often a
  // release notice. Reuse the same section and code filters as summaries.
  if (includeOverview) facts.overview = candidates.purpose.slice(0, 8).map(item => item.text);
  const seen = new Set();
  for (const type of ['purpose', 'features', 'scenarios']) {
    for (const { text } of candidates[type].sort((a, b) => b.priority - a.priority)) {
      const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (seen.has(key)) continue;
      seen.add(key);
      if (type === 'purpose') { facts.purpose = text; break; }
      facts[type].push(text);
      if (facts[type].length === (type === 'features' ? 3 : 2)) break;
    }
  }
  return facts;
}
