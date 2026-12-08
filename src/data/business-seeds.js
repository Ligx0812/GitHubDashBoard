// 直播电商生态的定向种子：只补采“当前快照缺失、但按时间窗口应入选”的仓库。
// 现有仓库的赛道归属由 business-verticals.js 的规则决定；这里只处理规则之外的明确人工归类。
export const BUSINESS_SEED_REPOSITORIES = Object.freeze([
  { fullName: 'HanyuanWang/LiveStream-Agent-Studio' },
  { fullName: 'PeterH0323/Streamer-Sales' },
]);

export const BUSINESS_MANUAL_TAGS = Object.freeze({
  'qiutongxue/oba-live-tool': ['livecommerce'],
  '3441293738/creatorhub': ['livecommerce'],
  'harry0703/MoneyPrinterTurbo': ['livecommerce'],
  'lipku/LiveTalking': ['livecommerce'],
  'HanyuanWang/LiveStream-Agent-Studio': ['livecommerce'],
  'PeterH0323/Streamer-Sales': ['livecommerce'],
  'chenfan0/fideo-live-record': ['livecommerce'],
  'stream-rec/stream-rec': ['livecommerce'],
  'saermart/DouyinLiveWebFetcher': ['livecommerce'],
  'cyber-xiaoya/cyber-xiaoya-live': ['livecommerce'],
  'garycaogan/gary-ai-live-avatar': ['livecommerce'],
  'pddamq/ReelFlow': ['livecommerce'],
  'pyqdcyy123-byte/IP-Bot': ['livecommerce'],
});
