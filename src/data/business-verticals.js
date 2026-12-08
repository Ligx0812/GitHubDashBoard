// 业务观察：独立于技术分类的业务赛道识别。
// 只在有明确业务信号时归类，避免把「插件市场」「应用商店」等技术词误当成电商。
import { BUSINESS_MANUAL_TAGS } from './business-seeds.js';
export const BUSINESS_VERSION = 4;
export const BUSINESS_WINDOW_YEARS = 3;
export const BUSINESS_MAINTENANCE_YEARS = 2;

export const BUSINESS_VERTICALS = Object.freeze([
  {
    id: 'ecommerce',
    label: '电商与零售',
    shortLabel: '电商',
    color: '#f0b36c',
    windowYears: 3,
    maintenanceYears: 2,
    description: '店铺、商城、订单、履约、选品、支付与电商内容工具',
  },
  {
    id: 'livecommerce',
    label: '直播电商',
    shortLabel: '直播电商',
    color: '#9bb7ff',
    windowYears: 3,
    maintenanceYears: 2,
    description: '直播中控、直播运营、直播录制、数字人直播与带货内容工具',
  },
]);
export const BUSINESS_VERTICAL_BY_ID = Object.fromEntries(BUSINESS_VERTICALS.map(item => [item.id, item]));

const TOPIC_STRONG = new Set([
  'ecommerce', 'e-commerce', 'ecommerce-platform', 'e-commerce-platform', 'ecommerce-website',
  'ecommerce-store', 'ecommerce-template', 'ecommerce-automation', 'online-store', 'online-shop',
  'shopping-cart', 'cross-border-ecommerce', 'dropshipping', 'print-on-demand', 'amazon-seller', 'shopify-app',
  'xianyu', 'goofish', 'second-hand', 'secondhand', '二手交易', 'used-marketplace',
]);
const TOPIC_WEAK = new Set([
  'shopify', 'woocommerce', 'magento', 'magento2', 'prestashop', 'saleor', 'medusajs', 'medusa',
  'vendure', 'sylius', 'opencart', 'nopcommerce', 'spree', 'marketplace', 'retail', 'pos',
  'point-of-sale', 'order-management', 'inventory-management', 'warehouse-management', 'fulfillment',
  'payment-gateway', 'storefront', 'erp', 'supply-chain', 'taobao', 'jd', 'ebay', 'etsy',
]);

// 描述/主题里的强业务短语；单次「e-commerce」提及只有 3 分，不足以单独入选。
const TEXT_RULES = [
  { label: 'general', weight: 3, re: /e-?commerce|electronic commerce|电商|电子商务/i },
  { label: 'platform', weight: 5,
    re: /online (store|shop)|storefront|store front|headless commerce|composable commerce|e-?commerce (platform|website|store|template)|电商平台|商城|店铺|小店|网店|独立站|跨境电商|跨境电子商务/i },
  { label: 'marketplace-brand', weight: 3,
    re: /闲鱼|goofish|淘宝|天猫|京东|拼多多/i },
  { label: 'brand', weight: 4,
    re: /shopify|woocommerce|magento|prestashop|saleor|medusajs|medusa|vendure|sylius|opencart|nopcommerce|spree commerce/i },
  { label: 'marketplace', weight: 4,
    re: /multi-?vendor|online marketplace|commerce marketplace|marketplace (platform|seller|vendor)|b2c (platform|commerce)|b2b commerce/i },
  { label: 'operations', weight: 3,
    re: /shopping cart|checkout (page|flow|system)|order management|inventory management|warehouse management|fulfillment|product information management|point of sale|pos system|retail pos|payment gateway|payment orchestration|product catalog|virtual goods|digital goods|商品管理|库存管理|订单管理|履约|收银|支付网关|商品库|选品|发卡|数字商品|虚拟商品|二手交易|二手|second-hand|secondhand|直播带货|带货|商品主图|商品图|详情页|上架|团购|小店|闲鱼|goofish/i },
  { label: 'retail', weight: 3,
    re: /retail (store|commerce|platform|software|inventory|pos|analytics|tech)|零售/i },
  { label: 'retail-inventory', weight: 4,
    re: /retail inventory|retail (inventory|pos|store|commerce) (solution|system|software|platform)/i },
  { label: 'dropshipping', weight: 4,
    re: /dropshipping|drop shipping|print on demand|subscription commerce|subscription box|cross-border ecommerce|amazon seller|etsy seller|ebay seller|亚马逊卖家|亚马逊选品|d2c|direct.to.consumer/i },
  { label: 'shopping', weight: 3,
    re: /shopping (experience|platform|agent|for|app)|merchant (agent|commerce|platform)|asin|listing optimization/i },
  { label: 'methodology', weight: -6,
    re: /方法论|教程|课程|电子书|实战手册|methodology|course|ebook/i },
];

const LIVE_TOPIC_COMMERCE = new Set([
  'live-commerce', 'livecommerce', 'live-shopping', 'live-selling', 'live-streaming-ecommerce',
  '直播电商', '直播带货', '直播中控',
]);
const LIVE_TOPIC_GENERIC = new Set([
  'live', 'streaming', 'live-streaming', 'livestream', 'douyin', 'kuaishou', 'xiaohongshu',
  'tiktok', '直播',
]);

// 直播电商的关键词分三档：明确业务短语直接命中；泛直播行为必须有“平台+直播”
// 连写补足；平台名、直播话题单独不计分，避免把 IPTV、音乐播放器、OBS 混进来。
const LIVE_TEXT_RULES = [
  { label: 'live-commerce', weight: 6,
    re: /直播电商|电商直播|直播带货|直播中控|直播运营|直播复盘|直播转录|直播弹幕|无人直播|数字人直播|直播销售|带货主播|live commerce|live-commerce|livestream commerce|live shopping|live selling|live stream shopping|streamer sales/i },
  { label: 'live-operations', weight: 3,
    re: /直播|直播流|直播录制|直播录像|直播监控|直播解析|直播下载|直播推流|live stream|livestream|live-stream|live recorder|live recording|live capture/i },
  { label: 'live-platform', weight: 3,
    re: /抖音直播|快手直播|小红书直播|视频号直播|淘宝直播|京东直播|douyin live|kuaishou live|xiaohongshu live|tiktok live/i },
  { label: 'novelty', weight: -4,
    re: /3d\s*打印|3d\s*printer|打印头|printer|打印机/i },
];

// 名称只作为辅助证据：按词边界匹配，避免 recommendation 中的 ecom、small 中的 mall。
const NAME_RE = /(?:^|[-_.])(commerce|e-?commerce|ecom|retail|checkout|mall)|(?:commerce|ecom|shop|store|cart|checkout)(?:$|[-_.])|电商|商城/i;

function scoreText(text) {
  if (typeof text !== 'string' || !text) return 0;
  return TEXT_RULES.reduce((total, rule) => total + (rule.re.test(text) ? rule.weight : 0), 0);
}

function scoreLiveText(text) {
  if (typeof text !== 'string' || !text) return 0;
  return LIVE_TEXT_RULES.reduce((total, rule) => total + (rule.re.test(text) ? rule.weight : 0), 0);
}

function classifyEcommerce(repository, topics) {
  let score = 0;
  if (topics.some(topic => TOPIC_STRONG.has(topic))) score += 3;
  if (topics.some(topic => TOPIC_WEAK.has(topic))) score += 1;
  score = Math.min(score, 6);
  // 原文与中文译文只取较高分，避免同一概念被两个语言版本重复计分。
  score += Math.max(
    scoreText(repository.description),
    scoreText(repository.descriptionZh),
  );
  if (typeof repository.name === 'string' && NAME_RE.test(repository.name)) score += 2;
  return score >= 5;
}

function classifyLiveCommerce(repository, topics) {
  let score = 0;
  if (topics.some(topic => LIVE_TOPIC_COMMERCE.has(topic))) score += 5;
  if (topics.some(topic => LIVE_TOPIC_GENERIC.has(topic))) score += 1;
  score = Math.min(score, 6);
  score += Math.max(
    scoreLiveText(repository.description),
    scoreLiveText(repository.descriptionZh),
  );
  return score >= 5;
}

/** 返回命中的业务赛道 ID；一个仓库可以同时属于电商和直播电商。 */
export function classifyBusinessVerticals(repository = {}) {
  const topics = (Array.isArray(repository.topics) ? repository.topics : [])
    .filter(topic => typeof topic === 'string').map(topic => topic.toLowerCase());
  const verticals = [];
  if (classifyEcommerce(repository, topics)) verticals.push('ecommerce');
  if (classifyLiveCommerce(repository, topics)) verticals.push('livecommerce');
  return verticals;
}

/** 规则识别之外的人工归类；仅对白名单仓库生效，不会因名称里带平台词而扩散。 */
export function manualBusinessTags(fullName) {
  return BUSINESS_MANUAL_TAGS[fullName] || [];
}

export function businessWindowStart(now = Date.now(), years = BUSINESS_WINDOW_YEARS) {
  const date = new Date(now);
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date.getTime();
}

export function withinBusinessWindow(createdAt, now = Date.now(), years = BUSINESS_WINDOW_YEARS) {
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && created >= businessWindowStart(now, years) && created <= now;
}

export function withinMaintenanceWindow(pushedAt, now = Date.now(), years = BUSINESS_MAINTENANCE_YEARS) {
  const pushed = Date.parse(pushedAt);
  return Number.isFinite(pushed) && pushed >= businessWindowStart(now, years) && pushed <= now;
}

export function businessWindowLabel(now = Date.now(), years = BUSINESS_WINDOW_YEARS) {
  return new Date(businessWindowStart(now, years)).toISOString().slice(0, 10);
}

export function businessMaintenanceLabel(now = Date.now(), years = BUSINESS_MAINTENANCE_YEARS) {
  return new Date(businessWindowStart(now, years)).toISOString().slice(0, 10);
}

/** 业务栏的筛选：可用、近三年创建、近两年有推送维护、命中指定业务、匹配搜索词。 */
export function selectBusinessProjects(projects, {
  business = 'ecommerce', query = '', now = Date.now(), years = null, maintenanceYears = null,
} = {}) {
  const vertical = BUSINESS_VERTICAL_BY_ID[business];
  const windowYears = years ?? vertical?.windowYears ?? BUSINESS_WINDOW_YEARS;
  const activeYears = maintenanceYears ?? vertical?.maintenanceYears ?? BUSINESS_MAINTENANCE_YEARS;
  const term = String(query || '').trim().toLowerCase();
  return (Array.isArray(projects) ? projects : []).filter((project) => {
    if (project.availability !== 'available') return false;
    if (!Array.isArray(project.businessTags) || !project.businessTags.includes(business)) return false;
    if (!withinBusinessWindow(project.createdAt, now, windowYears)) return false;
    if (!withinMaintenanceWindow(project.pushedAt, now, activeYears)) return false;
    if (!term) return true;
    const haystack = [
      project.fullName, project.name, project.description, project.descriptionZh, project.originalDescription,
      ...(project.businessLabels || []), ...(project.categoryTagLabels || []), ...(project.topics || []),
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(term);
  });
}
