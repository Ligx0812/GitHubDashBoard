# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

GitHub Pulse（GitHub 看板）：zero-dependency Node.js ≥20 ESM project. A static dashboard of sampled public GitHub repositories with verifiable star history. UI text, comments, and docs are in Chinese; keep it that way. `README.md` is the authoritative spec for statistics semantics — when code and README disagree, treat the README as the requirement.

## Commands

```bash
npm run dev            # static server on http://localhost:4173 (scripts/serve.mjs); also spawns background collection every 2h
npm test               # node --test tests/*.test.mjs
node --test tests/data.test.mjs          # single test file
node --test --test-name-pattern "..." tests/data.test.mjs   # single test
npm run sync           # persistent collector (scripts/sync-github-data.mjs)
npm run sync -- --dry --limit 5 --budget 10   # preview without writing files
npm run prune:logs     # prune over-count/expired run logs and an oversized coverage.jsonl.prev
npm run prune:logs -- --dry-run               # report what would be deleted only
npm run store import   # optional SQLite working copy: JSON -> src/data/pulse.db (Node 22.13+)
npm run store:verify   # byte-compare the SQLite rebuild against the three JSON files
npm run store:mirror   # import + verify (DB-primary runs verify only; use for manual re-import)
npm run manifest       # print src/data/data-manifest.json content; add --write to write it
npm run precompute     # build src/data/precomputed.json, directory.json and the chunked directory/index.json + chunk-xxx.json (same assembleSnapshot)
npm run browser:check  # real headless Chrome/CDP check: first paint, server-lite, static-lite chunks, lite and full fallback; auto free ports, CI adds --no-sandbox
node scripts/ci-fixtures.mjs   # CI-only: deterministic 8-project fixture datasets + real precompute incl. chunk index/chunk files (refuses a >1 MB real snapshot without --force)
npm run status         # print runtime status (data age, coverage, precompute/directory age, scheduler); --write saves src/data/status.json
```

Note: on 2026-10-20 GitHub Desktop auto-stashed a large uncommitted redesign (official star-history boards, classification v2, persisted translations, docs/) as `stash@{0}`; the code was restored from that stash the same day. If anything looks missing again, check `git stash list` before assuming a revert.

## Architecture

Data flows one way: collector → JSON files → browser.

- `scripts/sync-github-data.mjs` — CLI collector. Calls GitHub Search/REST, maintains a priority update queue (hot repos ≥100 weekly adds first, low-star tail rotates ~every other day), optional `--harvest` star-band discovery, description translation (Google → MyMemory), `.sync.lock` file lock, and atomic writes: history first, then snapshot.
- `scripts/serve.mjs` — static file server with an explicit allowlist of servable paths (credentials, scripts, and dotfiles are not web-readable). While running it triggers the collector every 2h (disable with `GITHUB_PULSE_AUTOSYNC=0`).
- `src/data/github-data.js` — browser-side data layer: keyword-based category classification, snapshot assembly, ranking (`selectProjects`), GitHub API mapping (`projectFromGitHub`), bounded Search sampling (`fetchGitHubProjects`), on-demand translation.
- `src/data/history.js` — UTC-day net growth: `calculateGrowth` compares today's sample to the exact UTC date 1/7/30 days back in `star-history.json`.
- `src/data/star-activity.js` — GitHub's official star-history endpoint (`/stargazers/history`, API version `2026-03-10`): validates weekly payloads, aggregates 3/7/30 complete-day additions, manages the browser-side cache with rate-limit/404 cooldown handling.
- `src/data/precompute.mjs` + `scripts/precompute.mjs` — `npm run precompute` runs the browser's own `assembleSnapshot` to write `src/data/precomputed.json` (boards/metrics/categories/business), `src/data/directory.json` (all available projects with derived fields) and the static-lite chunk directory `src/data/directory/index.json` + `chunk-xxx.json` (800 projects per chunk, ordered exactly like the page's `directoryProjects`: common-window `weekAdded` desc → stars desc → `fullName`). All are gitignored.
- `app.js` + `index.html` — UI; renders the snapshot, refreshes via live Search API calls (browser token optional, sessionStorage only). Client mode chain: precomputed first paint → **server-lite** (`/api/boards` + `/api/directory`, no big files) → **static-lite** (directory chunk index + only the chunks the current page needs; background prefetch of the rest for search; filters affect the directory only) → **directory-lite** (`directory.json`, last static fallback) → **full** (manual refresh / all derived files unavailable).
- `.github/workflows/sync-data.yml` — every 2h runs the collector; data travels through a rolling artifact (`github-data-latest`, restored at start, re-published after), never committed to git.
- `.github/workflows/e2e.yml` — clean-checkout browser E2E on ubuntu-latest: `node scripts/ci-fixtures.mjs` writes a deterministic 8-project fixture dataset (it refuses to overwrite a >1 MB real snapshot without `--force`) and rebuilds `precomputed.json` / `directory.json` / `directory/index.json` + `chunk-xxx.json` with the real precompute, then `npm run browser:check` runs headless Chrome (the runner ships `/usr/bin/google-chrome`) and uploads `.scratch/browser-check` as an artifact. The static-lite scenario blocks `/api/*`, asserts mode `static-lite` and that neither `directory.json` nor `github-snapshot.json` was requested; it is reported as skipped when the local chunk index has not been generated.

Persisted data: `src/data/github-snapshot.json` (repo metadata + last counts), `src/data/star-history.json` (last successful star count per repo per UTC day, ~45 days), `src/data/star-activity.json` (official daily additions). All three are **gitignored, local-only** — regenerated by the collector, shared between environments via the Actions artifact. The collector cold-starts from an empty registry when they are absent. `src/data/legacy-history.json` is quarantined pre-2026-09-25 data (tracked, static) — do not use it as a growth baseline.

Optional SQLite primary store: with `GITHUB_PULSE_STORE=sqlite` the collector opens `src/data/pulse.db` once per run and treats it as the working copy: non-empty DB data is loaded as the starting datasets, an empty DB is seeded from JSON; every JSON write site dual-writes the matching dataset in one transaction (`saveSnapshot` / `saveHistory` / `saveActivity`). A DB open/write failure warns once, disables the DB for the rest of the run and never breaks collection; the end-of-run step verifies bytes only (no JSON → DB re-import, so stale JSON cannot overwrite newer DB data). `scripts/fill-star-history.mjs` dual-writes the official-history dataset for the same reason. `src/data/pulse-store.mjs` still imports/exports those three JSON files byte-identically (order, indentation and escaping preserved) with `node:sqlite`; `npm run store import|export|verify|stats` remains the manual path. JSON stays the only format the browser, static server and Actions artifact read. The module needs Node 22.13+; on older runtimes the store tests skip.

Manifest: `scripts/manifest.mjs` writes `src/data/data-manifest.json` (`{ schemaVersion: 1, generatedAt, files: [{ name, bytes, sha256 }] }`, fixed `github-snapshot.json` → `star-history.json` → `star-activity.json` order, node:crypto sha256). The collector refreshes it after every completed non-dry round, `scripts/validate-data-artifact.mjs` rejects mismatches when it is present and stays compatible with artifacts that predate it, and the workflow publishes/restores it next to the JSON files. `npm run manifest` prints, `npm run manifest -- --write` writes; `--include-derived` also covers `precomputed.json` / `directory.json` (not used by the collector because precompute runs after collection in CI).

## Core invariants (tests enforce these)

- **Never synthesize data.** Unknown counts/dates are `null`, never zero-filled; missing baselines display "暂无基线", not nearest-date substitution. Unstarred-before-creation days are the only legitimate inferred zeros.
- **Availability lifecycle**: records without a traceable API sampling timestamp (`fetchedAt`) stay `unverified` candidates, excluded from all rankings; only a successful API response promotes them to `available`; 404s become `unavailable`.
- **Exact UTC-date baselines**: growth deltas compare against the exact date 1/7/30 days prior; day-boundary handling for official history follows the API's week timestamps, not UTC midnight assumptions.
- **Only repos created within the rolling last 3 years** are kept; the collector prunes aged-out repos and their history each run.
- Only public repositories, enforced at both collection and API-mapping layers.
