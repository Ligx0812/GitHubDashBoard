// SQLite 镜像/工作存储：把采集产出的三个 JSON 数据集导入一个事务化的数据库，
// 并能逐字节还原成同样的 JSON（浏览器、Actions artifact 和静态服务仍读 JSON）。
// 依赖 Node 22.13+ 的内置 node:sqlite（22.13 起无需 --experimental-sqlite）。
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA_VERSION = 1;
export const SNAPSHOT_FILE = 'github-snapshot.json';
export const HISTORY_FILE = 'star-history.json';
export const ACTIVITY_FILE = 'star-activity.json';
export const DATA_FILES = [SNAPSHOT_FILE, HISTORY_FILE, ACTIVITY_FILE];
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function defaultJsonDir(root = DEFAULT_ROOT) {
  return join(resolve(root), 'src/data');
}

export function defaultDbPath(root = DEFAULT_ROOT) {
  return join(resolve(root), 'src/data/pulse.db');
}

/** node:sqlite 只在真正打开数据库时加载，Node 20 上导入本模块不会失败。 */
async function loadSqlite() {
  try {
    return await import('node:sqlite');
  } catch (error) {
    const failure = new Error('pulse-store 需要 Node 22.13 或更新版本的 node:sqlite；当前进程无法加载它');
    failure.cause = error;
    throw failure;
  }
}

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function writeFileAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, path);
        break;
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50 * 2 ** attempt));
      }
    }
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** 行身份：优先稳定 githubId，缺 ID 时退回归一化全名，与浏览器/采集器一致。 */
export function projectKey(project) {
  if (Number.isSafeInteger(project?.githubId)) return `id:${project.githubId}`;
  return `name:${String(project?.fullName ?? '').toLowerCase()}`;
}

function assertPlainObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} 必须是 JSON 对象`);
}

function assertArray(value, name) {
  if (!Array.isArray(value)) throw new Error(`${name} 必须是数组`);
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    scope TEXT NOT NULL,
    seq INTEGER NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    value TEXT,
    PRIMARY KEY (scope, key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS projects (
    seq INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    data TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS history_repos (
    seq INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS history_entries (
    repo_seq INTEGER NOT NULL,
    date_seq INTEGER NOT NULL,
    date TEXT NOT NULL,
    stars INTEGER NOT NULL,
    PRIMARY KEY (repo_seq, date)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS activity_repos (
    seq INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL UNIQUE,
    data TEXT NOT NULL
  ) STRICT;
`;

/**
 * 打开（必要时创建）SQLite 存储。默认位于 <root>/src/data/pulse.db，
 * JSON 目录为 <root>/src/data。只读模式不会建库。
 */
export async function openPulseStore({ root = DEFAULT_ROOT, dbPath, jsonDir, readOnly = false } = {}) {
  const resolvedRoot = resolve(root);
  const databasePath = resolve(dbPath ?? defaultDbPath(resolvedRoot));
  const resolvedJsonDir = resolve(jsonDir ?? defaultJsonDir(resolvedRoot));
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(databasePath, { readOnly });
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    migrate(db);
  }
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`数据库 schema ${version} 比程序支持的 ${SCHEMA_VERSION} 更新；请升级代码而不是降级数据`);
  }
  let closed = false;

  function migrate(connection) {
    const current = connection.prepare('PRAGMA user_version').get().user_version;
    if (current > SCHEMA_VERSION) throw new Error(`数据库 schema ${current} 过新（支持 ${SCHEMA_VERSION}）`);
    if (current < 1) connection.exec(SCHEMA);
    if (current < SCHEMA_VERSION) connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  function clearSnapshot() {
    db.exec("DELETE FROM meta WHERE scope = 'snapshot'; DELETE FROM projects;");
  }

  function clearHistory() {
    db.exec('DELETE FROM history_entries; DELETE FROM history_repos;');
  }

  function clearActivity() {
    db.exec("DELETE FROM meta WHERE scope = 'activity'; DELETE FROM activity_repos;");
  }

  function clearAll() {
    clearSnapshot();
    clearHistory();
    clearActivity();
  }

  function datasetCounts() {
    return {
      projects: db.prepare('SELECT COUNT(*) AS count FROM projects').get().count,
      historyRepositories: db.prepare('SELECT COUNT(*) AS count FROM history_repos').get().count,
      historyEntries: db.prepare('SELECT COUNT(*) AS count FROM history_entries').get().count,
      activityRepositories: db.prepare('SELECT COUNT(*) AS count FROM activity_repos').get().count,
    };
  }

  /** 从未写入过任何行（而非数据集内容为空）的数据库需要从 JSON 冷启动。 */
  function databaseIsEmpty() {
    const row = db.prepare(`SELECT (SELECT COUNT(*) FROM meta) + (SELECT COUNT(*) FROM projects)
      + (SELECT COUNT(*) FROM history_repos) + (SELECT COUNT(*) FROM activity_repos) AS count`).get();
    return row.count === 0;
  }

  function insertSnapshot(snapshot) {
    assertPlainObject(snapshot, SNAPSHOT_FILE);
    const insertMeta = db.prepare('INSERT INTO meta(scope, seq, key, kind, value) VALUES (?, ?, ?, ?, ?)');
    const insertProject = db.prepare('INSERT INTO projects(seq, key, data) VALUES (?, ?, ?)');
    Object.entries(snapshot).forEach(([key, value], seq) => {
      if (key === 'projects') {
        assertArray(value, `${SNAPSHOT_FILE} 的 projects`);
        insertMeta.run('snapshot', seq, key, 'projects', null);
        value.forEach((project, index) => {
          assertPlainObject(project, `projects[${index}]`);
          insertProject.run(index, projectKey(project), JSON.stringify(project));
        });
      } else {
        insertMeta.run('snapshot', seq, key, 'json', JSON.stringify(value));
      }
    });
  }

  function insertHistory(history) {
    assertPlainObject(history, HISTORY_FILE);
    const insertRepo = db.prepare('INSERT INTO history_repos(seq, full_name) VALUES (?, ?)');
    const insertEntry = db.prepare('INSERT INTO history_entries(repo_seq, date_seq, date, stars) VALUES (?, ?, ?, ?)');
    Object.entries(history).forEach(([fullName, days], repoSeq) => {
      assertPlainObject(days, `${HISTORY_FILE} 的 ${fullName}`);
      insertRepo.run(repoSeq, fullName);
      Object.entries(days).forEach(([date, stars], dateSeq) => {
        if (!Number.isSafeInteger(stars)) throw new Error(`${HISTORY_FILE} 的 ${fullName}.${date} 不是安全整数`);
        insertEntry.run(repoSeq, dateSeq, date, stars);
      });
    });
  }

  function insertActivity(activity) {
    assertPlainObject(activity, ACTIVITY_FILE);
    const insertMeta = db.prepare('INSERT INTO meta(scope, seq, key, kind, value) VALUES (?, ?, ?, ?, ?)');
    const insertRepo = db.prepare('INSERT INTO activity_repos(seq, full_name, data) VALUES (?, ?, ?)');
    Object.entries(activity).forEach(([key, value], seq) => {
      if (key === 'repositories') {
        assertPlainObject(value, `${ACTIVITY_FILE} 的 repositories`);
        insertMeta.run('activity', seq, key, 'repositories', null);
        Object.entries(value).forEach(([fullName, record], index) => {
          assertPlainObject(record, `repositories.${fullName}`);
          insertRepo.run(index, fullName, JSON.stringify(record));
        });
      } else {
        insertMeta.run('activity', seq, key, 'json', JSON.stringify(value));
      }
    });
  }

  function buildSnapshot() {
    const result = {};
    for (const row of db.prepare("SELECT key, kind, value FROM meta WHERE scope = 'snapshot' ORDER BY seq").all()) {
      if (row.kind === 'projects') result.projects = db.prepare('SELECT data FROM projects ORDER BY seq').all().map(entry => JSON.parse(entry.data));
      else result[row.key] = JSON.parse(row.value);
    }
    return result;
  }

  function buildHistory() {
    const result = {};
    const entries = db.prepare('SELECT repo_seq, date, stars FROM history_entries ORDER BY repo_seq, date_seq').all();
    const byRepo = new Map();
    for (const entry of entries) {
      if (!byRepo.has(entry.repo_seq)) byRepo.set(entry.repo_seq, {});
      byRepo.get(entry.repo_seq)[entry.date] = entry.stars;
    }
    for (const repo of db.prepare('SELECT seq, full_name FROM history_repos ORDER BY seq').all()) {
      result[repo.full_name] = byRepo.get(repo.seq) ?? {};
    }
    return result;
  }

  function buildActivity() {
    const result = {};
    for (const row of db.prepare("SELECT key, kind, value FROM meta WHERE scope = 'activity' ORDER BY seq").all()) {
      if (row.kind === 'repositories') {
        const repositories = {};
        for (const entry of db.prepare('SELECT full_name, data FROM activity_repos ORDER BY seq').all()) repositories[entry.full_name] = JSON.parse(entry.data);
        result.repositories = repositories;
      } else {
        result[row.key] = JSON.parse(row.value);
      }
    }
    return result;
  }

  const store = {
    root: resolvedRoot,
    dbPath: databasePath,
    jsonDir: resolvedJsonDir,
    schemaVersion: SCHEMA_VERSION,

    /** 在一个写事务里执行 fn；抛错时整体回滚。 */
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = fn(db);
        db.exec('COMMIT');
        return value;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* 事务可能已被 SQLite 自动回滚。 */ }
        throw error;
      }
    },

    /** 从 JSON 目录导入全部三个数据集；先清空再写，单事务，失败不留下半份数据。 */
    async importJson({ dir = resolvedJsonDir } = {}) {
      const target = resolve(dir);
      const [snapshot, history, activity] = await Promise.all(DATA_FILES.map(file => readJsonFile(join(target, file))));
      return store.transaction(() => {
        clearAll();
        insertSnapshot(snapshot);
        insertHistory(history);
        insertActivity(activity);
        return datasetCounts();
      });
    },

    // 分类任务只需快照。星史尚未初始化时，已有的工程也必须保留。
    // 仅从未写入快照时允许退回 JSON。损坏的快照不能被旧副本覆盖。
    loadSnapshot() {
      const snapshot = buildSnapshot();
      if (!Object.keys(snapshot).length && !db.prepare('SELECT 1 FROM projects LIMIT 1').get()) return null;
      assertArray(snapshot.projects, 'snapshot.projects');
      return snapshot;
    },

    /** 用一个事务替换快照数据集；其他两个数据集的行保持不变。 */
    saveSnapshot(snapshot) {
      return store.transaction(() => {
        clearSnapshot();
        insertSnapshot(snapshot);
        return datasetCounts();
      });
    },

    /** 用一个事务替换星星历史数据集；快照与官方历史保持不变。 */
    saveHistory(history) {
      return store.transaction(() => {
        clearHistory();
        insertHistory(history);
        return datasetCounts();
      });
    },

    /** 用一个事务替换官方新增历史数据集；快照与本地历史保持不变。 */
    saveActivity(activity) {
      return store.transaction(() => {
        clearActivity();
        insertActivity(activity);
        return datasetCounts();
      });
    },

    /**
     * 从数据库重建三个数据集（复用 renderJson 的逐字节格式）。
     * 返回 null 表示数据库从未写入、内容不完整或行无法解析，调用方应回退到 JSON。
     */
    loadDatasets() {
      if (databaseIsEmpty()) return null;
      try {
        const rendered = store.renderJson();
        const snapshot = JSON.parse(rendered[SNAPSHOT_FILE]);
        const history = JSON.parse(rendered[HISTORY_FILE]);
        const activity = JSON.parse(rendered[ACTIVITY_FILE]);
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !Array.isArray(snapshot.projects)) return null;
        if (!history || typeof history !== 'object' || Array.isArray(history)) return null;
        if (!activity || typeof activity !== 'object' || Array.isArray(activity)
          || !activity.repositories || typeof activity.repositories !== 'object' || Array.isArray(activity.repositories)) return null;
        return { snapshot, history, activity };
      } catch {
        return null;
      }
    },

    /** 从数据库重建三个 JSON 的文本内容（不写盘）。 */
    renderJson() {
      return {
        [SNAPSHOT_FILE]: serialize(buildSnapshot()),
        [HISTORY_FILE]: serialize(buildHistory()),
        [ACTIVITY_FILE]: serialize(buildActivity()),
      };
    },

    /** 把数据库内容按原格式写回 JSON 目录（原子替换），供浏览器与 artifact 使用。 */
    async exportJson({ dir = resolvedJsonDir } = {}) {
      const target = resolve(dir);
      const rendered = store.renderJson();
      const files = [];
      for (const file of DATA_FILES) {
        await writeFileAtomic(join(target, file), rendered[file]);
        files.push({ file, bytes: Buffer.byteLength(rendered[file]) });
      }
      return { dir: target, files };
    },

    /** 逐字节对比数据库重建结果与磁盘 JSON；不相等时给出首个差异位置。 */
    async verifyJson({ dir = resolvedJsonDir } = {}) {
      const target = resolve(dir);
      const rendered = store.renderJson();
      const files = [];
      let ok = true;
      for (const file of DATA_FILES) {
        const expected = Buffer.from(rendered[file], 'utf8');
        let actual = null;
        try { actual = await readFile(join(target, file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        const equal = actual !== null && actual.equals(expected);
        if (!equal) ok = false;
        let firstDifference = null;
        if (!equal) {
          const size = Math.max(expected.length, actual?.length ?? 0);
          for (let index = 0; index < size; index += 1) {
            if (expected[index] !== actual?.[index]) { firstDifference = { offset: index, expected: expected.subarray(index, index + 24).toString('utf8'), actual: actual?.subarray(index, index + 24).toString('utf8') ?? '(缺失)' }; break; }
          }
        }
        files.push({ file, expectedBytes: expected.length, actualBytes: actual?.length ?? null, equal, firstDifference });
      }
      return { ok, dir: target, files };
    },

    stats() {
      const pages = db.prepare('SELECT COUNT(*) AS count FROM pragma_page_count()').get().count;
      const pageSize = db.prepare('PRAGMA page_size').get().page_size;
      return {
        dbPath: databasePath,
        schemaVersion: version,
        projects: db.prepare('SELECT COUNT(*) AS count FROM projects').get().count,
        historyRepositories: db.prepare('SELECT COUNT(*) AS count FROM history_repos').get().count,
        historyEntries: db.prepare('SELECT COUNT(*) AS count FROM history_entries').get().count,
        activityRepositories: db.prepare('SELECT COUNT(*) AS count FROM activity_repos').get().count,
        dbBytes: pages * pageSize,
      };
    },

    close() {
      if (closed) return;
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 只读或已关闭时无 WAL 可检查。 */ }
      db.close();
      closed = true;
    },
  };
  return store;
}

/** 便捷入口：导入、导出、校验一次完成。 */
export async function mirrorJsonToStore({ root = DEFAULT_ROOT, dbPath, jsonDir } = {}) {
  const store = await openPulseStore({ root, dbPath, jsonDir });
  try {
    const imported = await store.importJson({ dir: store.jsonDir });
    const verification = await store.verifyJson({ dir: store.jsonDir });
    return { imported, verification, dbPath: store.dbPath };
  } finally {
    store.close();
  }
}
