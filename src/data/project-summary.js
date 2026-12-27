import { readmeExcerpt, translateText } from './github-data.js';
import { extractReadmeFacts } from './readme-summary.js';

// 静态部署与服务端共用同一套降级路径。提取的句子带编号一起翻译，避免把功能错配为场景。
export async function summarizeByExtraction(markdown, name, translate = translateText) {
  const { purpose, features, scenarios } = extractReadmeFacts(markdown, { name });
  const items = [purpose, ...features, ...scenarios];
  const chinese = items.map(value => /\p{Script=Han}/u.test(value) ? value : '');
  // 补全技术缩写，避免翻译器将 LLM 误译成法学学位。
  const pending = items.flatMap((value, i) => value && !chinese[i]
    ? [`[${i}] ${value.replace(/\bLLMs?\b/g, 'large language models')}`] : []);
  if (pending.length) {
    try {
      const result = await translate(pending.join('\n'), { skipChinese: false });
      for (const [, index, value] of result.matchAll(/(?:^|\n)\s*[\[【](\d)[\]】]\s*([^\n]+)/g)) {
        if (index < items.length && !chinese[index] && /\p{Script=Han}/u.test(value)) chinese[index] = value.trim();
      }
    } catch { /* 服务不可用时保留原本就有的中文，不将英文标成中文摘要。 */ }
  }
  return {
    purpose: chinese[0],
    features: chinese.slice(1, 1 + features.length).filter(Boolean),
    scenarios: chinese.slice(1 + features.length).filter(Boolean),
    source: 'extract', excerpt: readmeExcerpt(markdown),
  };
}
