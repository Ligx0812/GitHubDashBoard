// 永久排除的工程：不再采集、不再进入榜单，也不出现在订阅与历史队列。
// 同时按稳定的 githubId 与仓库全名匹配，工程改名后也不会重新进入采集。
// 只记录无法通过公开仓库接口确认的项目，例如持续返回 HTTP 403 的仓库。
export const EXCLUDED_REPOSITORIES = Object.freeze([
  {
    githubId: 1448755573,
    fullName: 'ajayuv21/ozone-mastering-suite',
    reason: '仓库接口持续返回 HTTP 403',
    excludedAt: '2026-12-08',
  },
  {
    githubId: 1138556362,
    fullName: 'hoo-dles/morphe-patches',
    reason: '仓库接口持续返回 HTTP 403',
    excludedAt: '2026-12-08',
  },
]);

const excludedNames = new Set(EXCLUDED_REPOSITORIES.map(item => item.fullName.toLowerCase()));
const excludedIds = new Set(EXCLUDED_REPOSITORIES.map(item => item.githubId));

export function isExcludedRepository(repo) {
  if (typeof repo === 'string') return excludedNames.has(repo.toLowerCase());
  if (!repo || typeof repo !== 'object') return false;
  const githubId = Number(repo.githubId);
  if (Number.isSafeInteger(githubId) && excludedIds.has(githubId)) return true;
  return typeof repo.fullName === 'string' && excludedNames.has(repo.fullName.toLowerCase());
}
