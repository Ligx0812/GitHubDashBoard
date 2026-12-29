// Collect real metadata; exact UTC-date star baselines live in star-history.json.
// Never rewrite source code or synthesize missing counts or dates.
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyStarActivity, refreshStarActivity, summarizeStarActivity, classifyForbiddenResponse, quotaFromHeader, quotaPauseUntil } from '../src/data/star-activity.js';
import { discoverySearchPlan, classifyRepositoryDetails, translateWithProvider, withinScope, scopeCutoffMs } from '../src/data/github-data.js';
import { attachPushHistory, reconcileRepositoryState } from '../src/data/repository-state.js';
import { isExcludedRepository } from '../src/data/repository-exclusions.js';
import { BUSINESS_SEED_REPOSITORIES } from '../src/data/business-seeds.js';
import { metadataDayStart, metadataTotals } from '../src/data/collection-coverage.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 86_400_000;
const VALID_NAME = /^[\w.-]+\/[\w.-]+$/;
const integer = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const iso = (value) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const day = (value) => new Date(value).toISOString().slice(0, 10);
const isNonPublic = (data) => data.private === true || (data.visibility && data.visibility !== 'public');
export const needsAccessRecheck = repo => repo.availability === 'unavailable' && ['blocked', 'not-found'].includes(repo.accessIssue);

function clearAccessIssue(repo) {
  delete repo.accessIssue;
  delete repo.accessReason;
}

export function recordDailySample(history, fullName, stars, sampledAt) {
  if (!VALID_NAME.test(fullName) || integer(stars) === null) throw new Error('Invalid star sample');
  const cutoff = Date.parse(day(sampledAt)) - 45 * DAY_MS;
  const next = {};
  for (const [name, entries] of Object.entries(history)) {
    const kept = Object.fromEntries(Object.entries(entries).filter(([date, count]) =>
      /^\d{4}-\d{2}-\d{2}$/.test(date) && integer(count) !== null &&
      Date.parse(date) >= cutoff && Date.parse(date) <= Date.parse(day(sampledAt))));
    if (Object.keys(kept).length) next[name] = kept;
  }
  // Case variants of the same repository (e.g. after an owner rename) are one
  // repo: fold them into the canonical current casing instead of keeping
  // duplicate keys that strict JSON parsers reject.
  const lower = fullName.toLowerCase();
  let record = {};
  for (const name of Object.keys(next)) {
    if (name.toLowerCase() === lower) {
      record = { ...record, ...next[name] };
      delete next[name];
    }
  }
  // Only today's last sample changes. Earlier UTC days remain fixed baselines.
  next[fullName] = { ...record, [day(sampledAt)]: stars };
  return next;
}

export function toSnapshotProject(data, fetchedAt, previous = {}) {
  if (isNonPublic(data)) throw new Error('Non-public repository metadata is excluded');
  if (!VALID_NAME.test(data.full_name || '') || integer(data.stargazers_count) === null) {
    throw new Error('GitHub response lacks valid repository name or star count');
  }
  if (integer(data.id) && integer(previous.githubId) && data.id !== previous.githubId) previous = {};
  const description = typeof data.description === 'string' ? data.description : '';
  const language = typeof data.language === 'string' ? data.language : null;
  const topics = Array.isArray(data.topics) ? data.topics.filter((topic) => typeof topic === 'string') : [];
  const classification = classifyRepositoryDetails({ fullName: data.full_name, name: data.name, description, language, topics });
  // A changed original invalidates the persisted translation; identical text
  // keeps it so the Chinese description survives routine metadata refreshes.
  const keepTranslation = description === (previous.description || '');
  const project = {
    ...previous, id: data.full_name, githubId: integer(data.id) || integer(previous.githubId), fullName: data.full_name,
    name: data.name || data.full_name.split('/')[1],
    description,
    descriptionZh: keepTranslation ? previous.descriptionZh ?? null : null,
    descriptionZhAt: keepTranslation ? previous.descriptionZhAt ?? null : null,
    descriptionZhProvider: keepTranslation ? previous.descriptionZhProvider ?? null : null,
    descriptionSource: 'github-rest', provenance: 'GitHub REST repository metadata',
    htmlUrl: `https://github.com/${data.full_name}`,
    language,
    category: classification.category, categoryTags: classification.tags, categoryVersion: classification.version,
    stars: data.stargazers_count, forks: integer(data.forks_count),
    openIssues: integer(data.open_issues_count), license: data.license?.spdx_id || null,
    topics,
    createdAt: iso(data.created_at), pushedAt: iso(data.pushed_at), updatedAt: iso(data.updated_at),
    contributors: null, // Repository metadata does not contain this count.
    archived: data.archived === true, disabled: data.disabled === true,
    fetchedAt, sampleDate: day(fetchedAt), availability: 'available', lastAttemptAt: fetchedAt,
    nextRetryAt: null, lastError: null, source: 'github-rest', metadataSource: 'github-rest',
  };
  clearAccessIssue(project);
  // 本轮 REST 响应只提供 pushedAt，不能用新 fetchedAt 再次核验从旧对象展开的历史。
  return attachPushHistory(project, [previous, { fetchedAt, pushedAt: project.pushedAt }], Date.parse(fetchedAt));
}

/**
 * Persisted Chinese descriptions via the shared provider chain (Google
 * first, MyMemory fallback). Repositories are translated in descending
 * official weekly star additions, so the surge board gets Chinese copy
 * first; total stars only break ties. Repositories without activity data
 * sort last (-1). With `retranslate`, entries whose persisted translation
 * did not come from Google are redone so quality upgrades roll through the
 * corpus without touching already-Google translations. The first service
 * failure stops the run's translation phase; untranslated repositories
 * simply keep their original text until a later run.
 */
export async function translateDescriptions(repos, { fetchImpl = fetch, now = () => new Date().toISOString(), limit = 50, activity = null, retranslate = false, delayMs = 0,
  sleepImpl = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)) } = {}) {
  const nowMs = Date.parse(now());
  const pending = repos.filter((repo) => repo.availability === 'available' && !isExcludedRepository(repo) && typeof repo.description === 'string' &&
    repo.description.trim() && !/[一-龥]/.test(repo.description) &&
    (!repo.descriptionZh || (retranslate && repo.descriptionZhProvider !== 'google')))
    .sort((a, b) => {
      const addedLastWeek = (repo) => {
        const cached = activity?.repositories?.[repo.fullName];
        if (!cached) return -1;
        return summarizeStarActivity(cached, { now: nowMs, createdAt: repo.createdAt }).weekAdded ?? -1;
      };
      return addedLastWeek(b) - addedLastWeek(a) || (b.stars || 0) - (a.stars || 0) || a.fullName.localeCompare(b.fullName);
    });
  let translated = 0, stopped = false;
  for (const repo of pending.slice(0, Math.max(0, limit))) {
    if (translated > 0 && delayMs > 0) await sleepImpl(delayMs); // pace requests so scheduled bulk runs stay under provider limits
    try {
      const { text, provider } = await translateWithProvider(repo.description, { fetchImpl });
      if (provider === 'none') continue;
      repo.descriptionZh = text;
      repo.descriptionZhAt = iso(now());
      repo.descriptionZhProvider = provider;
      translated += 1;
    } catch {
      stopped = true; // Quota or outage: resume with the next collection run.
      break;
    }
  }
  return { translated, pending: pending.length, stopped };
}

/**
 * Update queue priority: staleness in hours, plus two boosts measured in
 * equivalent stale hours so a single numeric comparison orders the queue.
 * - Hot repositories (>= 100 official additions last week) are refreshed as if
 *   they were 48h stale, keeping surge rankings current regardless of the tail.
 * - Repositories whose last push sits near the 24h "daily update" boundary
 *   get a 24h boost so the board does not flip on stale metadata.
 * - Repositories below LOW_STAR_STARS sampled within LOW_STAR_INTERVAL_HOURS
 *   carry a negative boost: scarce daily capacity serves higher-star projects
 *   first, and the low-star tail rotates in roughly every other day. Projects
 *   never sampled successfully are unaffected — their staleness is maximal.
 * Without activity data the ordering is pure oldest-first, as before.
 */
const LOW_STAR_STARS = 1000;
const LOW_STAR_INTERVAL_HOURS = 36;

// 星史拒绝只触发一次仓库核验。仓库仍然公开时，后续轮次沿用最近的核验结果。
export function needsRepositoryCheck(project, activity, now) {
  if (project.availability !== 'available' || Date.parse(project.nextRetryAt) > now) return false;
  const status = activity?.status;
  const attempt = status?.historyAttempts?.[project.fullName];
  const unavailable = Date.parse(status?.historyUnavailable?.[project.fullName]);
  if (!(unavailable > now) && !(attempt?.errorKind === 'blocked' && Date.parse(attempt.retryAfter) > now)) return false;
  // 旧版历史缓存只有 404 的七天冷却截止时间。
  const failedAt = Date.parse(attempt?.at) || unavailable - 7 * DAY_MS;
  return failedAt > (Date.parse(project.fetchedAt) || 0);
}

export function buildUpdateQueue(projects, now, { activity = null, priorityMetadataNames = [] } = {}) {
  const nowMs = Date.parse(now);
  const priority = new Set(priorityMetadataNames);
  const needsAvailabilityCheck = repo => Number(needsRepositoryCheck(repo, activity, nowMs));
  const staleness = (repo) => (nowMs - (Date.parse(repo.fetchedAt) || 0)) / 3_600_000;
  const boost = (repo) => {
    let hours = 0;
    const cached = activity?.repositories?.[repo.fullName];
    if (cached) {
      const added = summarizeStarActivity(cached, { now: nowMs, createdAt: repo.createdAt }).weekAdded;
      if (added !== null && added >= 100) hours += 48;
    }
    const pushed = Date.parse(repo.pushedAt);
    if (Number.isFinite(pushed)) {
      const ageHours = (nowMs - pushed) / 3_600_000;
      if (ageHours >= 18 && ageHours <= 36) hours += 24;
    }
    if (Number.isFinite(repo.stars) && repo.stars < LOW_STAR_STARS && staleness(repo) < LOW_STAR_INTERVAL_HOURS)
      hours -= LOW_STAR_INTERVAL_HOURS;
    return hours;
  };
  return projects.filter((repo) => VALID_NAME.test(repo.fullName || '') &&
    !isExcludedRepository(repo) &&
    (!repo.nextRetryAt || Date.parse(repo.nextRetryAt) <= Date.parse(now)))
    .sort((a, b) => Number(priority.has(b.fullName)) - Number(priority.has(a.fullName)) ||
      needsAvailabilityCheck(b) - needsAvailabilityCheck(a) ||
      (staleness(b) + boost(b)) - (staleness(a) + boost(a)) ||
      Number(Boolean(a.createdAt)) - Number(Boolean(b.createdAt)) ||
      a.fullName.localeCompare(b.fullName));
}

export function discoveryQueries(now) {
  return discoverySearchPlan(now);
}

// Injected I/O lets tests exercise resuming and rate limiting without network.
export async function syncData({ snapshot, history = {}, fetchImpl = fetch,
  now = () => new Date().toISOString(), token = '', limit = 750, budget = 900,
  discover = true, discoveryPages = 2, reserve = 5, coreReserve = reserve, maxRuntimeMs = 20 * 60_000, activity = null,
  harvest = false, harvestMinStars = 1000, harvestMaxStars = null, harvestDelayMs = 2200,
  maxNewRepositories = Infinity, metadataNames = null, priorityMetadataNames = [], onCheckpoint = null, checkpointEvery = 250, discoveryPriority = null,
  seedRepositories = [] } = {}) {
  if (!Number.isSafeInteger(checkpointEvery) || checkpointEvery < 1) throw new Error('Invalid checkpoint interval');
  if (maxNewRepositories !== Infinity && (!Number.isSafeInteger(maxNewRepositories) || maxNewRepositories < 0)) throw new Error('Invalid new repository limit');
  if (!snapshot || !Array.isArray(snapshot.projects)) {
    throw new Error('Missing repository registry: src/data/github-snapshot.json');
  }
  // An empty registry is valid only when discovery, harvest, or explicit seeds can fill it;
  // a bare refresh of nothing is a misconfiguration.
  if (!snapshot.projects.length && !discover && !harvest && !seedRepositories.length) {
    throw new Error('Missing repository registry: src/data/github-snapshot.json');
  }
  const startedAt = iso(now());
  if (!startedAt) throw new Error('Invalid collection time');
  const initialState = reconcileRepositoryState(snapshot.projects.filter(repo => !isExcludedRepository(repo)),
    { history, starActivity: activity || emptyStarActivity(), now: Date.parse(startedAt) });
  const repos = new Map(initialState.projects.map(repo => [repo.fullName.toLowerCase(), repo]));
  const ids = new Map(initialState.projects.filter(repo => integer(repo.githubId)).map(repo => [repo.githubId, repo]));
  const deferred = new Map((snapshot.discoveryQueue || []).filter(p => VALID_NAME.test(p.fullName || '')
    && !isExcludedRepository(p)
    && (!p.createdAt || withinScope(p.createdAt, Date.parse(startedAt))))
    .map(p => [p.fullName.toLowerCase(), p]));
  // Exact business seeds are low-volume, whitelisted candidates. They bypass
  // keyword discovery but still go through the normal public-scope check when
  // their metadata is fetched; if a previous attempt is cooling down, keep it.
  const seedKeys = new Set();
  for (const seed of seedRepositories) {
    if (!VALID_NAME.test(seed?.fullName || '')) continue;
    const key = seed.fullName.toLowerCase();
    seedKeys.add(key);
    if (!deferred.has(key)) deferred.set(key, { fullName: seed.fullName, discoveredAt: startedAt, lastSeenAt: startedAt });
  }
  let newlyAdmitted = 0, rejectedCandidates = 0, identityReplacements = 0;
  let nextHistory = initialState.history;
  const nextActivity = initialState.starActivity;
  // Product scope is a rolling three-year creation window: every run prunes
  // repositories that have aged out, together with their star history.
  const scopeNow = Date.parse(startedAt);
  const daytime = discover && !harvest && discoveryPriority === 'today';
  let pruned = 0;
  for (const [key, repo] of [...repos.entries()]) {
    if (repo.availability === 'available' && repo.createdAt && !withinScope(repo.createdAt, scopeNow)) {
      repos.delete(key);
      if (repo.githubId) ids.delete(repo.githubId);
      delete nextHistory[repo.fullName];
      pruned += 1;
    }
  }
  // Orphan history entries (renames, earlier removals) have no consumer.
  const registryNames = new Set([...repos.values()].map((repo) => repo.fullName));
  for (const name of Object.keys(nextHistory)) {
    if (!registryNames.has(name)) delete nextHistory[name];
  }
  const warnings = [];
  const rates = structuredClone(snapshot.rateLimits || {});
  let requests = 0, failures = 0, unavailable = 0;
  let consecutiveFailures = 0;
  const startedClock = Date.now();
  let halted = Date.parse(snapshot.sync?.retryAfter) > Date.parse(startedAt);
  let latestSuccess = null, retryAfter = halted ? snapshot.sync.retryAfter : null;
  const refreshed = new Set();
  const discovery = [];
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'github-pulse-sync', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const warn = (message) => { if (warnings.length < 100) warnings.push(message); };
  if (pruned) warn(`${pruned} repositories aged out of the rolling three-year scope and were removed.`);
  const canRequest = (resource) => {
    if (halted || requests >= budget || Date.now() - startedClock >= maxRuntimeMs) return false;
    const rate = rates[resource];
    return !(rate && rate.remaining <= (resource === 'core' ? coreReserve : reserve) && Date.parse(rate.resetAt) > Date.parse(now()));
  };
  async function request(path, resource) {
    if (!canRequest(resource)) return {};
    requests += 1;
    const response = await fetchImpl(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(20_000) });
    const remainingHeader = response.headers.get('x-ratelimit-remaining');
    const resetHeader = response.headers.get('x-ratelimit-reset');
    const bucket = response.headers.get('x-ratelimit-resource') || resource;
    const left = quotaFromHeader(remainingHeader);
    if (left !== null) {
      rates[bucket] = { remaining: left,
        resetAt: resetHeader && Number.isFinite(Number(resetHeader)) ? new Date(Number(resetHeader) * 1000).toISOString() : null };
      if (bucket === 'core') {
        retryAfter = quotaPauseUntil(left, rates[bucket].resetAt, coreReserve, Date.parse(now()));
        if (retryAfter) halted = true;
      }
    }
    const forbidden = response.status === 403 ? await classifyForbiddenResponse(response) : null;
    if (response.status === 401 || response.status === 429 || forbidden?.kind === 'rate-limit') {
      const retrySeconds = Number(response.headers.get('retry-after'));
      halted = true;
      const clock = Date.parse(now());
      const reset = Date.parse(rates[bucket]?.resetAt);
      const waitUntil = retrySeconds > 0 ? clock + retrySeconds * 1000 : reset > clock ? reset : clock + 60_000;
      retryAfter = new Date(Math.max(Date.parse(retryAfter) || 0, waitUntil)).toISOString();
      warn(`GitHub HTTP ${response.status}; collection stopped until at least ${retryAfter}.`);
    }
    return { response, forbidden };
  }
  function accept(data, requestedName, fetchedAt, { accessRecheck = false } = {}) {
    // 永久排除的工程即使被搜索或收割命中，也不写入注册表或发现队列。
    if (isExcludedRepository({ fullName: String(data.full_name || requestedName), githubId: integer(data.id) })) return false;
    const requestedKey = requestedName.toLowerCase();
    const incomingId = integer(data.id);
    const requested = repos.get(requestedKey);
    const existing = repos.get(String(data.full_name).toLowerCase());
    const compatible = repo => repo && (!incomingId || !integer(repo.githubId) || repo.githubId === incomingId);
    const previous = ids.get(incomingId) || (compatible(requested) ? requested : null) || (compatible(existing) ? existing : null) || {};
    // 搜索索引可能滞后。已隐藏的工程须由登记项的仓库接口复核，不能凭搜索结果恢复。
    if (needsAccessRecheck(previous) && !accessRecheck) return false;
    const project = toSnapshotProject(data, fetchedAt, previous);
    const canonicalKey = project.fullName.toLowerCase();
    const isNew = !ids.has(incomingId) && !compatible(requested) && !compatible(existing);
    const replacesKnownName = isNew && incomingId && [requested, existing].some(p => p && integer(p.githubId) && p.githubId !== incomingId);
    if (isNew && !replacesKnownName && newlyAdmitted >= maxNewRepositories) {
      const old = deferred.get(canonicalKey);
      deferred.set(canonicalKey, { fullName: project.fullName, githubId: project.githubId, createdAt: project.createdAt,
        discoveredAt: old?.discoveredAt || fetchedAt, lastSeenAt: fetchedAt });
      return false;
    }
    // Search 也可能先观察到改名；用稳定 ID 合并，而非等旧名称单仓库请求重定向。
    const related = [...new Set([previous.fullName ? previous : null, requested, existing].filter(Boolean))];
    const namedRows = related.map(repo => repo === previous && !integer(repo.githubId) && incomingId
      ? { ...repo, githubId: incomingId } : repo);
    const names = new Set([...related, project].flatMap(repo => [repo.fullName, ...(repo.repositoryAliases || [])]));
    const selectNames = entries => Object.fromEntries([...names].filter(name => Object.hasOwn(entries || {}, name)).map(name => [name, entries[name]]));
    const state = reconcileRepositoryState([...namedRows, project], {
      now: Date.parse(fetchedAt),
      history: selectNames(nextHistory),
      starActivity: { schemaVersion: 1, repositories: selectNames(nextActivity.repositories), status: {
        historyUnavailable: selectNames(nextActivity.status.historyUnavailable),
        historyAttempts: selectNames(nextActivity.status.historyAttempts),
      } },
    });
    for (const repo of related) {
      repos.delete(repo.fullName.toLowerCase());
      if (repo.githubId) ids.delete(repo.githubId);
      refreshed.delete(repo.fullName.toLowerCase());
    }
    for (const name of names) {
      delete nextHistory[name];
      delete nextActivity.repositories[name];
      delete nextActivity.status.historyUnavailable?.[name];
      delete nextActivity.status.historyAttempts?.[name];
    }
    Object.assign(nextHistory, state.history);
    Object.assign(nextActivity.repositories, state.starActivity.repositories);
    for (const field of ['historyUnavailable', 'historyAttempts']) {
      nextActivity.status[field] = { ...nextActivity.status[field], ...state.starActivity.status[field] };
    }
    for (const repo of state.projects) {
      // 身份合并会保留旧行的可选字段。只在同一工程恢复公开后解除此前的历史冷却。
      if (accessRecheck && repo.fullName === project.fullName && repo.availability === 'available') {
        clearAccessIssue(repo);
        delete nextActivity.status.historyUnavailable[repo.fullName];
        delete nextActivity.status.historyAttempts[repo.fullName];
      }
      repos.set(repo.fullName.toLowerCase(), repo);
      if (repo.githubId) ids.set(repo.githubId, repo);
    }
    nextHistory = recordDailySample(nextHistory, project.fullName, project.stars, fetchedAt);
    refreshed.add(canonicalKey);
    consecutiveFailures = 0;
    latestSuccess = fetchedAt;
    if (isNew && !replacesKnownName) newlyAdmitted++;
    if (replacesKnownName) identityReplacements++;
    deferred.delete(requestedKey);
    deferred.delete(canonicalKey);
    return true;
  }
  // 先消费已发现但尚未正式收录的候选；重新核实当前公开状态，不伪造采样时间。
  if (!daytime && (discover || harvest || seedRepositories.length) && maxNewRepositories > 0) {
    for (const [key, candidate] of [...deferred.entries()]) {
      if (!discover && !harvest && !seedKeys.has(key)) continue;
      if (newlyAdmitted >= maxNewRepositories || !canRequest('core')) break;
      if (Date.parse(candidate.nextRetryAt) > Date.parse(now())) continue;
      if (ids.has(candidate.githubId) || (repos.has(key) && compatibleCandidate(repos.get(key), candidate))) { deferred.delete(key); continue; }
      try {
        const { response } = await request(`/repos/${candidate.fullName.split('/').map(encodeURIComponent).join('/')}`, 'core');
        if (response?.status === 404) { deferred.delete(key); rejectedCandidates++; continue; }
        if (!response?.ok) throw new Error(response ? `HTTP ${response.status}` : 'request budget exhausted');
        const data = await response.json();
        if (isNonPublic(data) || !withinScope(data.created_at, Date.parse(now()))) { deferred.delete(key); rejectedCandidates++; continue; }
        accept(data, candidate.fullName, iso(now()));
      } catch (error) {
        failures++;
        deferred.set(key, { ...candidate, nextRetryAt: retryAfter || new Date(Date.parse(now()) + 3600000).toISOString() });
        warn(`Deferred candidate ${candidate.fullName}: ${error.message}`);
        if (++consecutiveFailures >= 5) { halted = true; break; }
      }
    }
  }
  function compatibleCandidate(repo, candidate) {
    return !integer(repo.githubId) || !integer(candidate.githubId) || repo.githubId === candidate.githubId;
  }
  // Harvest mode replaces bounded discovery: star-band slicing enumerates the
  // whole high-star tail of the rolling scope, not just each window's top 200.
  const harvestCoverage = { minStars: harvestMinStars, maxStars: harvestMaxStars, scopeStart: day(scopeCutoffMs(scopeNow)), bands: [], fetched: 0, completedAt: null };
  if (harvest && newlyAdmitted < maxNewRepositories) {
    const pace = () => harvestDelayMs > 0 ? new Promise((resolvePace) => setTimeout(resolvePace, harvestDelayMs)) : null;
    const scopeQ = `created:>=${day(scopeCutoffMs(scopeNow))} is:public`;
    const searchPage = async (starsQ, page, perPage) => {
      // Authenticated Search permits 30 requests/minute; pacing keeps long
      // harvest runs clear of the secondary rate limit.
      await pace();
      const params = new URLSearchParams({ q: `${scopeQ} ${starsQ}`, sort: 'stars', order: 'desc', per_page: String(perPage), page: String(page) });
      const { response } = await request(`/search/repositories?${params}`, 'search');
      if (!response?.ok) throw new Error(response ? `HTTP ${response.status}` : 'request budget exhausted');
      return response.json();
    };
    // Split [lo, hi] (hi null = unbounded) until every band fits the 1000-result
    // page cap; a single star value over the cap cannot be split further.
    const split = async (lo, hi) => {
      const starsQ = hi === null ? `stars:>=${lo}` : hi === lo ? `stars:${lo}` : `stars:${lo}..${hi}`;
      if (!canRequest('search')) return [{ stars: starsQ, total: null, truncated: true }];
      const countResult = await searchPage(starsQ, 1, 1);
      const total = integer(countResult.total_count) ?? 0;
      if (total > 1000 && (hi === null || hi > lo)) {
        const mid = hi === null ? lo * 2 - 1 : lo + Math.floor((hi - lo) / 2);
        return [...await split(lo, mid), ...await split(mid + 1, hi)];
      }
      return [{ stars: starsQ, total, truncated: total > 1000 }];
    };
    try {
      const bands = await split(harvestMinStars, harvestMaxStars ?? null);
      for (const band of bands) {
        if (newlyAdmitted >= maxNewRepositories) break;
        const cov = { query: `${scopeQ} ${band.stars}`, stars: band.stars, totalCount: band.total,
          fetched: 0, pages: 0, truncated: band.truncated };
        harvestCoverage.bands.push(cov);
        if (band.truncated) warn(`Harvest band ${band.stars} exceeds the 1000-result cap; only the top 1000 by stars are collected.`);
        for (let page = 1; page <= 10 && cov.fetched < Math.min(band.total ?? 0, 1000); page += 1) {
          if (!canRequest('search') || newlyAdmitted >= maxNewRepositories) break;
          try {
            const result = await searchPage(band.stars, page, 100);
            if (!Array.isArray(result.items)) throw new Error('Invalid repository search result');
            consecutiveFailures = 0;
            cov.pages += 1;
            const fetchedAt = iso(now());
            for (const item of result.items) {
              if (isNonPublic(item)) { warn('Non-public harvest result excluded.'); continue; }
              if (item.created_at && !withinScope(item.created_at, scopeNow)) continue;
              accept(item, item.full_name, fetchedAt);
              cov.fetched += 1;
            }
            if (result.items.length < 100) break;
          } catch (error) {
            failures += 1;
            consecutiveFailures += 1;
            if (consecutiveFailures >= 5) { halted = true; warn('Five consecutive request failures; preserving successful samples and stopping.'); }
            warn(`Harvest (${band.stars}, page ${page}): ${error.message}`);
            break;
          }
        }
        harvestCoverage.fetched += cov.fetched;
        if (halted) break;
      }
      harvestCoverage.admissionPaused = newlyAdmitted >= maxNewRepositories;
      harvestCoverage.completedAt = harvestCoverage.admissionPaused ? null : iso(now());
    } catch (error) {
      failures += 1;
      warn(`Harvest planning: ${error.message}`);
    }
  }
  if (discover && !harvest && newlyAdmitted < maxNewRepositories) {
    const previousDiscovery = new Map((snapshot.coverage?.discovery || []).map(item => [item.id, item]));
    const recentPriority = item => discoveryPriority === 'recent' && item.id.startsWith('recent-') ? Number(item.days) : 100;
    // 日间只取北京时间今天新建的公开仓库首页，保留凌晨大范围发现的轮转进度和候选队列。
    const plan = daytime ? [{ id: 'today', kind: 'today',
      query: `created:>=${new Date(metadataDayStart(scopeNow)).toISOString().replace('.000Z', 'Z')} is:public` }]
      : discoveryQueries(startedAt).sort((a, b) => recentPriority(a) - recentPriority(b) ||
      (Date.parse(previousDiscovery.get(a.id)?.completedAt) || 0) - (Date.parse(previousDiscovery.get(b.id)?.completedAt) || 0));
    for (const item of plan) {
      if (newlyAdmitted >= maxNewRepositories) break;
      const end = Math.floor(scopeNow / DAY_MS) * DAY_MS;
      const query = discoveryPriority === 'recent' && item.kind === 'recent'
        ? `created:${day(end - item.days * DAY_MS)}..${day(end - DAY_MS)} is:public` : item.query;
      const coverage = { ...item, query, totalCount: null, fetched: 0, pages: 0, incomplete: false, truncated: true,
        completedAt: previousDiscovery.get(item.id)?.completedAt || null };
      discovery.push(coverage);
      for (let page = 1; page <= discoveryPages; page += 1) {
        if (!canRequest('search') || newlyAdmitted >= maxNewRepositories) break;
        try {
          const params = new URLSearchParams({ q: query, sort: 'stars', order: 'desc', per_page: '100', page: String(page) });
          const { response } = await request(`/search/repositories?${params}`, 'search');
          if (!response?.ok) throw new Error(response ? `HTTP ${response.status}` : 'request budget exhausted');
          const result = await response.json();
          if (!Array.isArray(result.items)) throw new Error('Invalid repository search result');
          consecutiveFailures = 0;
          coverage.totalCount = integer(result.total_count);
          coverage.incomplete ||= result.incomplete_results === true;
          coverage.pages += 1;
          const fetchedAt = iso(now());
          for (const item of result.items) {
            if (isNonPublic(item)) { warn('Non-public discovery result excluded.'); continue; }
            if (daytime) {
              if (newlyAdmitted >= maxNewRepositories) break;
              const created = Date.parse(item.created_at);
              if (!(created >= metadataDayStart(scopeNow) && created <= Date.parse(fetchedAt))) continue;
            }
            // Defense in depth: results outside the rolling three-year
            // creation scope never enter the registry, even if a query leaks them.
            if (item.created_at && !withinScope(item.created_at, scopeNow)) continue;
            accept(item, item.full_name, fetchedAt);
          }
          coverage.fetched += result.items.length;
          coverage.truncated = coverage.incomplete || coverage.totalCount === null || coverage.fetched < coverage.totalCount;
          coverage.attemptedAt = fetchedAt;
          coverage.admissionPaused = newlyAdmitted >= maxNewRepositories;
          if (coverage.admissionPaused) coverage.truncated = true;
          if (!coverage.admissionPaused && (page === discoveryPages || result.items.length < 100 || coverage.fetched >= Math.min(coverage.totalCount ?? 1000, 1000))) coverage.completedAt = fetchedAt;
          if (result.items.length < 100 || coverage.fetched >= Math.min(coverage.totalCount ?? 1000, 1000)) break;
        } catch (error) {
          failures += 1;
          consecutiveFailures += 1;
          if (consecutiveFailures >= 5) { halted = true; warn('Five consecutive request failures; preserving successful samples and stopping.'); }
          warn(`Discovery (${item.id}, page ${page}): ${error.message}`);
          break;
        }
      }
    }
  }
  const targets = metadataNames && new Set(metadataNames);
  const candidates = [...repos.values()].filter(repo => (!targets || targets.has(repo.fullName)) && !refreshed.has(repo.fullName.toLowerCase()));
  const eligible = buildUpdateQueue(candidates, startedAt, { activity: nextActivity, priorityMetadataNames });
  const queue = eligible.slice(0, limit);
  for (const repo of queue) {
    if (!canRequest('core')) break;
    const attemptedAt = iso(now());
    try {
      // 旧名称可能已转让或被复用，复核优先按稳定 ID 查找原工程。
      const accessRecheck = needsAccessRecheck(repo);
      const byId = accessRecheck && integer(repo.githubId) > 0;
      const path = byId ? `/repositories/${repo.githubId}` : `/repos/${repo.fullName.split('/').map(encodeURIComponent).join('/')}`;
      const { response, forbidden } = await request(path, 'core');
      if (forbidden?.kind === 'rate-limit') break; // 全局退避不能让碰巧命中的仓库停用七天。
      const blocked = forbidden?.kind === 'blocked';
      if (blocked || response?.status === 404 || response?.status === 451) {
        consecutiveFailures = 0;
        unavailable += 1;
        const item = { ...repo, availability: 'unavailable', lastAttemptAt: attemptedAt,
          lastError: blocked ? 'HTTP 403 Repository access blocked' : `HTTP ${response.status}`,
          nextRetryAt: new Date(Date.parse(attemptedAt) + 7 * DAY_MS).toISOString() };
        clearAccessIssue(item);
        if (blocked) {
          item.accessIssue = 'blocked';
          if (forbidden.reason) item.accessReason = forbidden.reason;
        } else if (response.status === 404) item.accessIssue = 'not-found';
        repos.set(repo.fullName.toLowerCase(), item);
        warn(`${repo.fullName}: unavailable through the public API (HTTP ${response.status}).`);
        continue;
      }
      if (response?.status === 403) {
        consecutiveFailures = 0;
        repos.set(repo.fullName.toLowerCase(), { ...repo, lastAttemptAt: attemptedAt, lastError: 'HTTP 403',
          nextRetryAt: new Date(Date.parse(attemptedAt) + 7 * DAY_MS).toISOString() });
        warn(`${repo.fullName}: HTTP 403 for this repository; cooling it down for seven days.`);
        continue;
      }
      if (!response?.ok) throw new Error(response ? `HTTP ${response.status}` : 'request budget exhausted');
      const data = await response.json();
      if (byId && data.id !== repo.githubId) throw new Error('Repository ID mismatch during access recheck');
      if (isNonPublic(data)) {
        unavailable += 1;
        repos.set(repo.fullName.toLowerCase(), { id: repo.fullName, fullName: repo.fullName, githubId: repo.githubId ?? null,
          repositoryAliases: repo.repositoryAliases || [],
          repositoryAliasExclusions: repo.repositoryAliasExclusions || [],
          name: repo.fullName.split('/')[1], stars: null, forks: null, openIssues: null,
          description: '', language: null, license: null, topics: [], contributors: null,
          createdAt: null, pushedAt: null, updatedAt: null, fetchedAt: null,
          availability: 'unavailable', lastError: 'Repository is not public', lastAttemptAt: attemptedAt,
          nextRetryAt: new Date(Date.parse(attemptedAt) + 7 * DAY_MS).toISOString() });
        delete nextHistory[repo.fullName];
        delete nextActivity.repositories[repo.fullName];
        delete nextActivity.status.historyUnavailable?.[repo.fullName];
        delete nextActivity.status.historyAttempts?.[repo.fullName];
        warn(`${repo.fullName}: non-public metadata excluded.`);
        continue;
      }
      if (accessRecheck && data.private !== false && data.visibility !== 'public') {
        throw new Error('Repository access recheck lacks public visibility');
      }
      accept(data, repo.fullName, iso(now()), { accessRecheck });
    } catch (error) {
      failures += 1;
      consecutiveFailures += 1;
      if (consecutiveFailures >= 5) { halted = true; warn('Five consecutive request failures; preserving successful samples and stopping.'); }
      repos.set(repo.fullName.toLowerCase(), { ...repo, lastAttemptAt: attemptedAt,
        lastError: error.message, nextRetryAt: retryAfter || new Date(Date.parse(attemptedAt) + 3_600_000).toISOString() });
      warn(`${repo.fullName}: ${error.message}`);
    } finally {
      if (onCheckpoint && requests > 0 && requests % checkpointEvery === 0) await onCheckpoint({
        projects: [...repos.values()], history: nextHistory, starActivity: nextActivity,
        rateLimits: rates, fetchedAt: latestSuccess, requests, refreshed: refreshed.size,
      });
    }
  }
  const projects = [...repos.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
  const pending = projects.filter((repo) => !repo.fetchedAt && repo.availability !== 'unavailable').length;
  const searched = daytime && Boolean(discovery[0]?.attemptedAt);
  const stoppedEarly = halted || (!searched && (requests >= budget || !canRequest('core') || (discover && !canRequest('search'))));
  if (stoppedEarly) warn('Collection stopped at a request/time budget or upstream error; later runs resume with the oldest successful samples first.');
  if (!refreshed.size && !searched) warn('No repository metadata was collected; previous successful collection time is unchanged.');
  const result = !refreshed.size && !searched ? 'failed' : failures || unavailable || stoppedEarly || pending || eligible.length > limit ? 'partial' : 'success';
  return {
    exitCode: result === 'failed' ? 1 : 0,
    snapshot: {
      ...snapshot, schemaVersion: 1, source: 'cached', fetchedAt: latestSuccess || snapshot.fetchedAt || null,
      projects, discoveryQueue: [...deferred.values()].sort((a, b) => String(a.discoveredAt).localeCompare(String(b.discoveredAt))),
      rateLimits: rates, warning: warnings.join(' '), warnings,
      coverage: { ...snapshot.coverage, scope: 'tracked-repositories', exhaustive: false,
        registered: projects.length, available: projects.filter((repo) => repo.availability === 'available').length,
        sampledCount: projects.filter((repo) => integer(repo.stars) !== null && repo.availability === 'available').length,
        metadataVerified: projects.filter((repo) => repo.createdAt && repo.availability === 'available').length,
        unavailable: projects.filter((repo) => repo.availability === 'unavailable').length,
        pending, fetchedThisRun: refreshed.size,
        queuedCandidates: deferred.size,
        discoveryAdmission: { limit: Number.isFinite(maxNewRepositories) ? maxNewRepositories : null,
          admitted: newlyAdmitted, queued: deferred.size, rejected: rejectedCandidates, identityReplacements,
          paused: newlyAdmitted >= maxNewRepositories },
        ...(searched && { daytimeDiscovery: discovery[0] }),
        discovery: discover && !harvest && !daytime ? discovery : snapshot.coverage?.discovery || [],
        discoveryAt: discover && !harvest && !daytime ? startedAt : snapshot.coverage?.discoveryAt || null,
        harvest: harvest ? harvestCoverage : snapshot.coverage?.harvest || null,
        note: 'Tracked repositories are limited to a rolling three-year creation window; star-sorted discovery is not a global growth ranking.' },
      sync: { startedAt, result, requests, refreshed: refreshed.size, failures, unavailable, retryAfter },
    }, history: nextHistory, starActivity: nextActivity,
  };
}

export function atomicWriteJson(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, path); break; }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
        // Windows读文件或安全软件短暂占用目标时等待释放，绝不先删除有效目标。
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * 2 ** attempt);
      }
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// SQLite 主存储（GITHUB_PULSE_STORE=sqlite）：采集期间三个数据集同时写入
// src/data/pulse.db，JSON 仍是浏览器、静态服务与 Actions artifact 的交换格式。
// 打开失败或任意一次写入失败都只告警一次，并在本轮剩余时间退回 JSON 模式，
// 绝不让存储问题打断采集或伪造采集结果。
function createPrimaryStoreHandle(store, warn) {
  let enabled = true;
  let warned = false;
  const disable = (action, error) => {
    enabled = false;
    if (!warned) {
      warned = true;
      warn(`! SQLite ${action} failed (${error.message}); continuing in JSON mode for the rest of this run.`);
    }
    return false;
  };
  const persist = (action, operation) => {
    if (!enabled) return false;
    try { operation(); return true; }
    catch (error) { return disable(action, error); }
  };
  return {
    store,
    get enabled() { return enabled; },
    /** 数据库里的初始数据集；空库、内容不完整或不可解析时返回 null，让调用方回退到 JSON。 */
    load() {
      if (!enabled) return null;
      try { return store.loadDatasets(); }
      catch (error) { disable('read', error); return null; }
    },
    /** 首次启用时用 JSON 冷启动数据库；三个数据集各自一个事务。 */
    seed({ snapshot, history, activity }) {
      return persist('seed', () => {
        store.saveSnapshot(snapshot);
        store.saveHistory(history);
        store.saveActivity(activity);
      });
    },
    saveSnapshot(snapshot) { return persist('snapshot write', () => store.saveSnapshot(snapshot)); },
    saveHistory(history) { return persist('history write', () => store.saveHistory(history)); },
    saveActivity(activity) { return persist('activity write', () => store.saveActivity(activity)); },
    async verify() {
      if (!enabled) return null;
      try { return await store.verifyJson(); }
      catch (error) { disable('verify', error); return null; }
    },
    close() {
      try { store.close(); }
      catch (error) { warn(`! SQLite close failed (${error.message}).`); }
    },
  };
}

/**
 * 按 GITHUB_PULSE_STORE=sqlite 打开主存储；未启用或打开失败返回 null（调用方走 JSON 模式）。
 * storeModule 仅供测试注入假模块；生产路径动态加载真实的 pulse-store。
 */
export async function openPrimaryStore({ root = ROOT, env = process.env, warn = console.warn, storeModule = null } = {}) {
  if (env.GITHUB_PULSE_STORE !== 'sqlite') return null;
  try {
    const module = storeModule ?? await import('../src/data/pulse-store.mjs');
    const store = await module.openPulseStore({ root });
    return createPrimaryStoreHandle(store, warn);
  } catch (error) {
    warn(`! SQLite primary store unavailable (${error.message}); this run uses JSON only.`);
    return null;
  }
}

/**
 * 主存储模式下不再把 JSON 重新导入 SQLite（那会用旧 JSON 覆盖更新的数据库），
 * 只逐字节核对两边；存储从未打开时保留旧的镜像行为，失败仍只告警。
 */
export async function verifyStoreIfEnabled(primary = null, { root = ROOT, env = process.env } = {}) {
  if (env.GITHUB_PULSE_STORE !== 'sqlite') return null;
  if (primary) {
    const verification = await primary.verify();
    if (verification?.ok) return verification;
    if (verification) {
      console.warn('! SQLite primary store does not match the JSON files; run `npm run store:verify`.');
      process.exitCode = 1;
    }
    return verification;
  }
  try {
    const { mirrorJsonToStore } = await import('../src/data/pulse-store.mjs');
    const result = await mirrorJsonToStore({ root });
    console.log(JSON.stringify({ stage: 'store-mirror', verified: result.verification.ok, ...result.imported }));
    if (!result.verification.ok) {
      console.warn('! SQLite mirror does not match the JSON files; run `npm run store:verify`.');
      process.exitCode = 1;
    }
    return result.verification;
  } catch (error) {
    console.warn(`! SQLite mirror skipped: ${error.message}`);
    return null;
  }
}

/**
 * 每轮完成的非 dry 采集后刷新数据清单（三个 JSON 的字节数与 sha256，best effort）。
 * 清单必须与本轮写出的文件一致，否则下一次 artifact 校验会把有效进度判成损坏。
 */
export async function writeDataManifest({ root = ROOT, dry = false, log = console.log, warn = console.warn } = {}) {
  if (dry) return null;
  try {
    const { writeManifest } = await import('./manifest.mjs');
    const { path, manifest } = await writeManifest({ root });
    log(JSON.stringify({ stage: 'manifest', path, files: manifest.files.length }));
    return manifest;
  } catch (error) {
    warn(`! Data manifest skipped: ${error.message}`);
    return null;
  }
}

const ownedLocks = new Map();
function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true; // 无法证实已退出时保持互斥。
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// 短暂的文件操作也互斥：避免两个进程同时检查死锁后删除对方刚取得的锁。
function withSyncGuard(path, isProcessAlive, operation) {
  const guardPath = `${path}.guard`;
  const guard = JSON.stringify({ pid: process.pid, owner: randomUUID() });
  const claimGuard = () => writeFileSync(guardPath, guard, { encoding: 'utf8', flag: 'wx' });
  try {
    try { claimGuard(); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = readFileSync(guardPath, 'utf8');
      const held = JSON.parse(previous);
      if (isProcessAlive(held.pid) || readFileSync(guardPath, 'utf8') !== previous) return false;
      unlinkSync(guardPath);
      claimGuard();
    }
  } catch (error) {
    if (['EEXIST', 'ENOENT'].includes(error.code) || error instanceof SyntaxError) return false;
    throw error;
  }
  try { return operation(); }
  finally {
    try { if (readFileSync(guardPath, 'utf8') === guard) unlinkSync(guardPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function acquireSyncLock(path, { now = () => new Date().toISOString(), isProcessAlive = processIsAlive } = {}) {
  const absolute = resolve(path);
  return withSyncGuard(absolute, isProcessAlive, () => {
    const owner = randomUUID();
    const claim = () => {
      writeFileSync(absolute, JSON.stringify({ pid: process.pid, acquiredAt: now(), owner }), { encoding: 'utf8', flag: 'wx' });
      ownedLocks.set(absolute, owner);
      return true;
    };
    try { return claim(); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    try {
      const previous = readFileSync(absolute, 'utf8');
      const held = JSON.parse(previous);
      // 兼容旧版只有 pid/acquiredAt 的锁；运行再久也不能接管仍存活的进程。
      if (isProcessAlive(held.pid) || readFileSync(absolute, 'utf8') !== previous) return false;
      unlinkSync(absolute);
      return claim();
    } catch (error) {
      if (['ENOENT', 'EEXIST'].includes(error.code) || error instanceof SyntaxError) return false;
      throw error;
    }
  });
}

export function releaseSyncLock(path) {
  const absolute = resolve(path);
  const owner = ownedLocks.get(absolute);
  if (!owner) return false;
  return withSyncGuard(absolute, processIsAlive, () => {
    try {
      const held = JSON.parse(readFileSync(absolute, 'utf8'));
      if (held.owner !== owner || held.pid !== process.pid) {
        ownedLocks.delete(absolute);
        return false;
      }
      unlinkSync(absolute);
      ownedLocks.delete(absolute);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') { ownedLocks.delete(absolute); return false; }
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  });
}

export function resolveToken() {
  if (process.env.GITHUB_TOKEN?.trim()) return process.env.GITHUB_TOKEN.trim();
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
}

export function parseArguments(args) {
  const result = { dry: false, discover: true, limit: 750, budget: 900, discoveryPages: 2, translate: true, translateLimit: 50, translateDelay: 0, retranslate: false, harvest: false, harvestMinStars: 1000, harvestMaxStars: null, harvestDelayMs: 2200 };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry') result.dry = true;
    else if (arg === '--manual') result.manual = true;
    else if (arg === '--discover') result.discover = true;
    else if (arg === '--no-discover') result.discover = false;
    else if (arg === '--no-translate') result.translate = false;
    else if (arg === '--retranslate') result.retranslate = true;
    else if (arg === '--history-only') result.historyOnly = true;
    else if (arg === '--harvest') result.harvest = true;
    else if (arg === '--business-seeds') result.businessSeeds = true;
    else if (['--limit', '--budget', '--discovery-pages', '--translate-limit', '--translate-delay', '--harvest-min', '--harvest-max', '--harvest-delay'].includes(arg)) {
      const value = Number(args[++index]);
      if (!Number.isSafeInteger(value) || value < (arg === '--harvest-delay' ? 0 : 1)) throw new Error(`${arg} requires a positive integer`);
      result[{ '--limit': 'limit', '--budget': 'budget', '--discovery-pages': 'discoveryPages', '--translate-limit': 'translateLimit', '--translate-delay': 'translateDelay', '--harvest-min': 'harvestMinStars', '--harvest-max': 'harvestMaxStars', '--harvest-delay': 'harvestDelayMs' }[arg]] = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (result.discoveryPages > 10) throw new Error('GitHub Search exposes at most 10 pages of 100 results');
  return result;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  let registration = null;
  try { registration = JSON.parse(readFileSync(join(ROOT, '.scratch/scheduled-sync/task-registration.json'), 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (registration?.Revision === 'v2' && !options.manual) {
    console.log(JSON.stringify({ stage: 'skipped', reason: 'managed-scheduler', requests: 0 }));
    return;
  }
  const lockPath = join(ROOT, 'src/data/.sync.lock');
  if (!options.dry && !acquireSyncLock(lockPath)) {
    console.log('Another collector holds the sync lock; this run exits without touching data files.');
    return;
  }
  try {
    const result = await runSync(options);
    process.exitCode = result.exitCode;
  } finally {
    if (!options.dry) releaseSyncLock(lockPath);
  }
}

export async function runSync(options) {
  // SQLite 主存储：整轮采集共用一个连接，任何出口（含异常）都保证关闭。
  const primary = await openPrimaryStore({ root: ROOT });
  try {
    return await runSyncWithStore(options, primary);
  } finally {
    primary?.close();
  }
}

async function runSyncWithStore(options, primary) {
  const remaining = maximum => Math.max(0, Math.min(maximum, (options.deadlineAt ?? Infinity) - Date.now()));
  const snapshotPath = join(ROOT, 'src/data/github-snapshot.json');
  const historyPath = join(ROOT, 'src/data/star-history.json');
  const activityPath = join(ROOT, 'src/data/star-activity.json');
  // Data files are local-only (gitignored); a fresh checkout or CI runner
  // starts from an empty registry and rebuilds through discovery.
  let snapshot = { schemaVersion: 1, projects: [] };
  let history = {};
  let activity = emptyStarActivity();
  // DB 主模式优先使用数据库里的当前数据；空库、内容不完整或不可解析时才读 JSON，
  // 并在第一次写入前把 JSON 冷启动进数据库。
  const stored = primary?.load() ?? null;
  if (stored) {
    snapshot = stored.snapshot;
    history = stored.history;
    activity = stored.activity;
    console.log(JSON.stringify({ stage: 'store-primary', source: 'sqlite', dbPath: primary.store.dbPath }));
  } else {
    try { snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!Array.isArray(snapshot.projects)) snapshot.projects = [];
    try { history = JSON.parse(readFileSync(historyPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { activity = JSON.parse(readFileSync(activityPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (primary && !options.dry) primary.seed({ snapshot, history, activity });
  }
  const token = resolveToken();
  if (!token) console.log('No token: GitHub permits 60 unauthenticated core requests/hour; response headers control this run.');
  const reconciled = reconcileRepositoryState(snapshot.projects.filter(repo => !isExcludedRepository(repo)), { history, starActivity: activity });
  snapshot = { ...snapshot, projects: reconciled.projects };
  history = reconciled.history;
  activity = reconciled.starActivity;
  const activityBefore = activity;
  if (!options.managedHistory) activity = await refreshStarActivity(snapshot.projects, activity, { token,
    limit: Math.min(options.limit, options.historyOnly ? options.budget : Math.floor(options.budget / 3)), maxRuntimeMs: remaining(5 * 60_000) });
  const activityRequests = activity.status.attemptedAt === activityBefore.status?.attemptedAt ? 0 : activity.status.requests || 0;
  if (!options.dry) {
    atomicWriteJson(activityPath, activity);
    primary?.saveActivity(activity);
  }
  console.log(`Official star history: ${activityRequests} requests; ${activity.status.message || 'cache ready'}`);
  if (options.historyOnly) {
    if (!options.dry) {
      atomicWriteJson(historyPath, history);
      atomicWriteJson(snapshotPath, snapshot);
      primary?.saveHistory(history);
      primary?.saveSnapshot(snapshot);
      await verifyStoreIfEnabled(primary);
      await writeDataManifest();
    }
    return { requests: activityRequests, exitCode: activity.status.failures && !activity.status.updated ? 1 : 0 };
  }
  const outcome = await syncData({ ...options, seedRepositories: options.businessSeeds ? BUSINESS_SEED_REPOSITORIES : [], maxRuntimeMs: remaining(options.maxRuntimeMs ?? 20 * 60_000), budget: Math.max(0, options.budget - activityRequests), snapshot, history, token, activity,
    onCheckpoint: options.checkpoint && !options.dry ? async state => {
      atomicWriteJson(historyPath, state.history);
      atomicWriteJson(activityPath, state.starActivity);
      const checkpointSnapshot = { ...snapshot, projects: state.projects, rateLimits: state.rateLimits,
        fetchedAt: state.fetchedAt || snapshot.fetchedAt,
        sync: { ...snapshot.sync, result: 'partial', requests: state.requests, refreshed: state.refreshed, checkpointAt: new Date().toISOString() } };
      atomicWriteJson(snapshotPath, checkpointSnapshot);
      primary?.saveHistory(state.history);
      primary?.saveActivity(state.starActivity);
      primary?.saveSnapshot(checkpointSnapshot);
      const at = Date.now();
      const available = state.projects.filter(p => p.availability === 'available' && p.fetchedAt && withinScope(p.createdAt, at));
      console.log(JSON.stringify({ stage: 'metadata-checkpoint', requests: state.requests, refreshed: state.refreshed,
        at: new Date(at).toISOString(), metadata: metadataTotals(available, at).metrics }));
    } : null });
  activity = outcome.starActivity;
  if (!options.dry) {
    atomicWriteJson(activityPath, activity);
    primary?.saveActivity(activity);
  }
  // Probe official history for newly discovered candidates (fresh cohorts and
  // the surge channel) with whatever request budget remains, so a promising
  // repository can enter the boards in this run instead of the next one.
  const probeBudget = Math.min(Math.max(0, options.budget - activityRequests - outcome.snapshot.sync.requests), 120);
  let probeRequests = 0;
  if (!options.managedHistory && probeBudget > 0 && remaining(2 * 60_000) > 0) {
    const probed = await refreshStarActivity(outcome.snapshot.projects, activity, { token, limit: probeBudget, maxRuntimeMs: remaining(2 * 60_000) });
    if (probed.status.attemptedAt !== activity.status?.attemptedAt) {
      activity = probed;
      probeRequests = probed.status.requests || 0;
      if (!options.dry) {
        atomicWriteJson(activityPath, activity);
        primary?.saveActivity(activity);
      }
      console.log(`Candidate history probes: ${probed.status.requests || 0} requests, ${probed.status.updated || 0} repositories updated.`);
    }
  }
  // Persisted Chinese descriptions: a separate translation-service budget,
  // hottest repositories first; service failures pause until the next run.
  let translation = { translated: 0, pending: 0, stopped: false };
  if (options.translate) {
    const translateLimit = Math.min(options.translateLimit, Math.max(0, Math.floor((remaining(Infinity) - 30000) / (5100 + (options.translateDelay || 0)))));
    translation = await translateDescriptions(outcome.snapshot.projects, { limit: translateLimit, activity, retranslate: options.retranslate, delayMs: options.translateDelay });
    if (translation.stopped) console.warn('! Description translation paused (service quota or outage); originals kept for the next run.');
  }
  if (!options.dry) {
    // Keep official star history aligned with the registry: entries for
    // pruned or removed repositories have no consumers left.
    const registeredNames = new Set(outcome.snapshot.projects.map((repo) => repo.fullName));
    const before = Object.keys(activity.repositories || {}).length;
    activity.repositories = Object.fromEntries(Object.entries(activity.repositories || {})
      .filter(([fullName]) => registeredNames.has(fullName)));
    if (Object.keys(activity.repositories).length !== before) {
      atomicWriteJson(activityPath, activity);
      primary?.saveActivity(activity);
    }
    // Publish snapshot last so it cannot advertise samples missing from history.
    atomicWriteJson(historyPath, outcome.history);
    atomicWriteJson(snapshotPath, outcome.snapshot);
    primary?.saveHistory(outcome.history);
    primary?.saveSnapshot(outcome.snapshot);
  }
  console.log(`${options.dry ? 'DRY RUN (no files written): ' : ''}${outcome.snapshot.sync.result}; ${outcome.snapshot.sync.refreshed} repositories collected, ${outcome.snapshot.sync.requests} requests; ${translation.translated} descriptions translated (${translation.pending} pending).`);
  for (const warning of outcome.snapshot.warnings) console.warn(`! ${warning}`);
  // 阶段间共享退避需要把本轮实际观察到的限额时刻带出去：元数据与官方历史各自的
  // retryAfter 都要算，协调器据此决定后续阶段是否还要发请求。
  const retryAfter = [outcome.snapshot.sync.retryAfter, activity.status?.retryAfter]
    .filter(value => Number.isFinite(Date.parse(value))).sort().at(-1) || null;
  // 主存储模式只做逐字节核对；清单在任何完成的非 dry 轮次后刷新，保证 artifact
  // 里的清单始终描述本轮实际写出的 JSON。
  if (!options.dry) {
    await verifyStoreIfEnabled(primary);
    await writeDataManifest();
  }
  return { requests: activityRequests + outcome.snapshot.sync.requests + probeRequests, exitCode: outcome.exitCode, result: outcome.snapshot.sync.result,
    admitted: outcome.snapshot.coverage.discoveryAdmission.admitted,
    unavailable: outcome.snapshot.sync.unavailable, failures: outcome.snapshot.sync.failures, retryAfter };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`Sync failed: ${error.message}`); process.exitCode = 1; });
}
