// storage.js — persistence layer for Reiggums WHOOP MCP
// Uses Node's built-in SQLite (node:sqlite, requires Node >= 22.5; use node:24-alpine).
// Zero npm dependencies, DB lives on the same Railway volume as the token file.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DB_FILE = process.env.DB_FILE || '/data/whoop.db';
const LOCAL_TZ = process.env.LOCAL_TZ || 'America/Toronto';
const BACKFILL_DAYS = Number(process.env.BACKFILL_DAYS || 90);
const SYNC_STALE_MINUTES = Number(process.env.SYNC_STALE_MINUTES || 30);
const SYNC_OVERLAP_HOURS = 48; // re-fetch window so late-scored records get updated

// ---------------------------------------------------------------------------
// helpers

function localDay(iso, offset) {
  // Convert a UTC timestamp + WHOOP timezone_offset ("-05:00") to a local YYYY-MM-DD.
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  let mins = 0;
  const m = /^([+-])(\d{2}):(\d{2})/.exec(offset || '');
  if (m) mins = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  return new Date(t + mins * 60_000).toISOString().slice(0, 10);
}

function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function localDayNow() {
  // "Today" in the user's timezone, not the server's (UTC) — a 10pm dinner in
  // Toronto must not land on tomorrow's date.
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: LOCAL_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return todayIso();
  }
}

function slug(name) {
  return String(name).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Per-kind config: endpoint, how to derive a stable primary id, and the local day.
// recovery has no own id and no timezone offset — it is keyed and dated via its cycle.
const KINDS = {
  cycle:    { endpoint: '/cycle',            id: r => String(r.id),       day: r => localDay(r.start, r.timezone_offset) },
  sleep:    { endpoint: '/activity/sleep',   id: r => String(r.id),       day: r => localDay(r.end, r.timezone_offset) },
  workout:  { endpoint: '/activity/workout', id: r => String(r.id),       day: r => localDay(r.start, r.timezone_offset) },
  recovery: { endpoint: '/recovery',         id: r => String(r.cycle_id), day: () => null }
};

const METRICS = {
  recovery_score:    { label: 'Recovery %',        pick: d => d.recovery_score },
  hrv_ms:            { label: 'HRV (ms)',          pick: d => d.hrv_ms },
  rhr:               { label: 'Resting HR (bpm)',  pick: d => d.rhr },
  strain:            { label: 'Day strain',        pick: d => d.strain },
  sleep_hours:       { label: 'Sleep (h)',         pick: d => d.sleep_hours },
  sleep_performance: { label: 'Sleep perf %',      pick: d => d.sleep_performance },
  sleep_efficiency:  { label: 'Sleep efficiency %',pick: d => d.sleep_efficiency },
  calories:          { label: 'Calories burned (kcal)', pick: d => d.calories },
  calories_in:       { label: 'Calories eaten (kcal)',  pick: d => d.calories_in },
  protein_g:         { label: 'Protein (g)',            pick: d => d.protein_g },
  carbs_g:           { label: 'Carbs (g)',              pick: d => d.carbs_g },
  fat_g:             { label: 'Fat (g)',                pick: d => d.fat_g }
};

// ---------------------------------------------------------------------------

export function createStore({ whoopGet }) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const db = new DatabaseSync(DB_FILE);

  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS records (
      kind       TEXT NOT NULL,
      id         TEXT NOT NULL,
      day        TEXT,
      start      TEXT,
      end        TEXT,
      updated_at TEXT,
      raw        TEXT NOT NULL,
      synced_at  TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    );
    CREATE INDEX IF NOT EXISTS idx_records_kind_day ON records(kind, day);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);

  const upsertStmt = db.prepare(`
    INSERT INTO records (kind, id, day, start, end, updated_at, raw, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (kind, id) DO UPDATE SET
      day = excluded.day, start = excluded.start, [end] = excluded.[end],
      updated_at = excluded.updated_at, raw = excluded.raw, synced_at = excluded.synced_at
  `);

  function upsert(kind, rec) {
    const cfg = KINDS[kind];
    upsertStmt.run(
      kind, cfg.id(rec), cfg.day(rec),
      rec.start ?? null, rec.end ?? null, rec.updated_at ?? null,
      JSON.stringify(rec), new Date().toISOString()
    );
  }

  function getMeta(key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  function setMeta(key, value) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  // -------------------------------------------------------------------------
  // sync

  async function syncKind(kind, sinceIso) {
    const cfg = KINDS[kind];
    let nextToken;
    let count = 0;
    let pages = 0;
    do {
      const query = { limit: 25 };
      if (sinceIso) query.start = sinceIso;
      if (nextToken) query.nextToken = nextToken;
      const page = await whoopGet(cfg.endpoint, query);
      for (const rec of page.records || []) { upsert(kind, rec); count++; }
      nextToken = page.next_token;
      pages++;
      if (pages > 200) break; // hard stop, ~5000 records per kind per sync
    } while (nextToken);
    return count;
  }

  async function sync({ days } = {}) {
    const lastSync = getMeta('last_sync_at');
    let sinceIso;
    if (days) {
      sinceIso = isoDaysAgo(days);
    } else if (lastSync) {
      sinceIso = new Date(Date.parse(lastSync) - SYNC_OVERLAP_HOURS * 3_600_000).toISOString();
    } else {
      sinceIso = isoDaysAgo(BACKFILL_DAYS);
    }

    const counts = {};
    for (const kind of Object.keys(KINDS)) {
      counts[kind] = await syncKind(kind, sinceIso);
    }
    const now = new Date().toISOString();
    setMeta('last_sync_at', now);
    return { synced_at: now, since: sinceIso, counts, total_records: totalRecords() };
  }

  // Sync-on-read: refresh if the store is stale; never let a Whoop hiccup break reads.
  async function ensureFresh() {
    const lastSync = getMeta('last_sync_at');
    const stale = !lastSync || Date.now() - Date.parse(lastSync) > SYNC_STALE_MINUTES * 60_000;
    if (!stale) return { refreshed: false };
    try {
      const result = await sync();
      return { refreshed: true, ...result };
    } catch (error) {
      return { refreshed: false, sync_error: error.message };
    }
  }

  function totalRecords() {
    return db.prepare('SELECT COUNT(*) AS n FROM records').get().n;
  }

  // -------------------------------------------------------------------------
  // reads

  function getDailySummaries({ startDate, endDate } = {}) {
    const end = endDate || todayIso();
    const start = startDate || new Date(Date.parse(end) - 29 * 86_400_000).toISOString().slice(0, 10);

    const rows = db.prepare(`
      WITH days AS (
        SELECT DISTINCT day FROM records
        WHERE day IS NOT NULL AND kind IN ('cycle','sleep','workout','meal') AND day BETWEEN ? AND ?
      ),
      cycles AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY day ORDER BY start DESC) AS rn
        FROM records WHERE kind = 'cycle' AND day IS NOT NULL
      ),
      sleeps AS (
        SELECT day, raw, ROW_NUMBER() OVER (
          PARTITION BY day
          ORDER BY json_extract(raw, '$.score.stage_summary.total_in_bed_time_milli') DESC
        ) AS rn
        FROM records
        WHERE kind = 'sleep' AND day IS NOT NULL AND json_extract(raw, '$.nap') = 0
      ),
      day_workouts AS (
        SELECT day,
               COUNT(*) AS workout_count,
               json_group_array(json_object(
                 'sport', COALESCE(json_extract(raw, '$.sport_name'), 'unknown'),
                 'strain', ROUND(json_extract(raw, '$.score.strain'), 1),
                 'minutes', CAST((julianday([end]) - julianday(start)) * 1440 AS INTEGER)
               )) AS workouts
        FROM records WHERE kind = 'workout' AND day IS NOT NULL
        GROUP BY day
      ),
      day_meals AS (
        SELECT day,
               COUNT(*)                                              AS meals_logged,
               CAST(SUM(json_extract(raw, '$.calories')) AS INTEGER) AS calories_in,
               CAST(SUM(json_extract(raw, '$.protein_g')) AS INTEGER) AS protein_g,
               CAST(SUM(json_extract(raw, '$.carbs_g')) AS INTEGER)   AS carbs_g,
               CAST(SUM(json_extract(raw, '$.fat_g')) AS INTEGER)     AS fat_g,
               json_group_array(json_object(
                 'name', json_extract(raw, '$.name'),
                 'meal_type', json_extract(raw, '$.meal_type'),
                 'calories', json_extract(raw, '$.calories')
               )) AS meals
        FROM records WHERE kind = 'meal' AND day IS NOT NULL
        GROUP BY day
      )
      SELECT
        d.day,
        json_extract(r.raw, '$.score.recovery_score')                          AS recovery_score,
        ROUND(json_extract(r.raw, '$.score.hrv_rmssd_milli'), 1)               AS hrv_ms,
        json_extract(r.raw, '$.score.resting_heart_rate')                      AS rhr,
        ROUND(json_extract(c.raw, '$.score.strain'), 1)                        AS strain,
        CAST(json_extract(c.raw, '$.score.kilojoule') * 0.239006 AS INTEGER)   AS calories,
        ROUND((json_extract(s.raw, '$.score.stage_summary.total_in_bed_time_milli')
             - json_extract(s.raw, '$.score.stage_summary.total_awake_time_milli')) / 3600000.0, 2)
                                                                               AS sleep_hours,
        json_extract(s.raw, '$.score.sleep_performance_percentage')            AS sleep_performance,
        json_extract(s.raw, '$.score.sleep_efficiency_percentage')             AS sleep_efficiency,
        ROUND(json_extract(s.raw, '$.score.respiratory_rate'), 1)              AS respiratory_rate,
        COALESCE(w.workout_count, 0)                                           AS workout_count,
        COALESCE(w.workouts, '[]')                                             AS workouts_json,
        COALESCE(m.meals_logged, 0)                                            AS meals_logged,
        m.calories_in                                                          AS calories_in,
        m.protein_g                                                            AS protein_g,
        m.carbs_g                                                              AS carbs_g,
        m.fat_g                                                                AS fat_g,
        COALESCE(m.meals, '[]')                                                AS meals_json
      FROM days d
      LEFT JOIN cycles c ON c.day = d.day AND c.rn = 1
      LEFT JOIN records r ON r.kind = 'recovery' AND r.id = c.id
      LEFT JOIN sleeps s ON s.day = d.day AND s.rn = 1
      LEFT JOIN day_workouts w ON w.day = d.day
      LEFT JOIN day_meals m ON m.day = d.day
      ORDER BY d.day DESC
    `).all(start, end);

    return rows.map(row => ({
      ...row,
      workouts: JSON.parse(row.workouts_json),
      meals: JSON.parse(row.meals_json),
      workouts_json: undefined,
      meals_json: undefined
    }));
  }

  function getTrends({ metric, days = 30 } = {}) {
    const def = METRICS[metric];
    if (!def) {
      throw new Error(`Unknown metric "${metric}". Valid metrics: ${Object.keys(METRICS).join(', ')}`);
    }
    const endDate = todayIso();
    const startDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const daily = getDailySummaries({ startDate, endDate });

    const series = daily
      .map(d => ({ day: d.day, value: def.pick(d) }))
      .filter(p => p.value !== null && p.value !== undefined)
      .reverse(); // oldest first

    if (series.length === 0) {
      return { metric, label: def.label, days, series: [], summary: null, note: 'No data in range — run whoop_sync first.' };
    }

    const values = series.map(p => p.value);
    const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
    const half = Math.floor(series.length / 2);
    const firstHalf = values.slice(0, half);
    const secondHalf = values.slice(half);

    return {
      metric,
      label: def.label,
      days,
      series,
      summary: {
        count: values.length,
        latest: values[values.length - 1],
        average: Math.round(avg(values) * 100) / 100,
        min: Math.min(...values),
        max: Math.max(...values),
        first_half_avg: half > 0 ? Math.round(avg(firstHalf) * 100) / 100 : null,
        second_half_avg: Math.round(avg(secondHalf) * 100) / 100,
        direction: half > 0 ? (avg(secondHalf) > avg(firstHalf) ? 'up' : avg(secondHalf) < avg(firstHalf) ? 'down' : 'flat') : 'flat'
      }
    };
  }

  // -------------------------------------------------------------------------
  // nutrition writes (meals + recipes live in the same records table)

  function logMeal(args = {}) {
    let { name, recipe_name, servings = 1, meal_type, calories, protein_g, carbs_g, fat_g, notes, day, estimated } = args;

    if (recipe_name) {
      const row = db.prepare("SELECT raw FROM records WHERE kind = 'recipe' AND id = ?").get(slug(recipe_name));
      if (!row) throw new Error(`No saved recipe named "${recipe_name}". Use save_recipe first, or log with explicit macros.`);
      const recipe = JSON.parse(row.raw);
      const s = num(servings) ?? 1;
      name = name || recipe.name;
      calories  = calories  ?? (recipe.calories  != null ? recipe.calories  * s : null);
      protein_g = protein_g ?? (recipe.protein_g != null ? recipe.protein_g * s : null);
      carbs_g   = carbs_g   ?? (recipe.carbs_g   != null ? recipe.carbs_g   * s : null);
      fat_g     = fat_g     ?? (recipe.fat_g     != null ? recipe.fat_g     * s : null);
    }

    if (!name) throw new Error('Meal needs a name (or a recipe_name).');

    const meal = {
      id: crypto.randomUUID(),
      name: String(name),
      meal_type: meal_type || null,
      calories: num(calories),
      protein_g: num(protein_g),
      carbs_g: num(carbs_g),
      fat_g: num(fat_g),
      servings: num(servings) ?? 1,
      recipe: recipe_name ? slug(recipe_name) : null,
      notes: notes || null,
      estimated: Boolean(estimated),
      logged_at: new Date().toISOString()
    };
    const mealDay = day || localDayNow();

    upsertStmt.run('meal', meal.id, mealDay, meal.logged_at, null, meal.logged_at, JSON.stringify(meal), new Date().toISOString());

    const totals = db.prepare(`
      SELECT COUNT(*) AS meals_logged,
             CAST(SUM(json_extract(raw, '$.calories')) AS INTEGER)  AS calories_in,
             CAST(SUM(json_extract(raw, '$.protein_g')) AS INTEGER) AS protein_g,
             CAST(SUM(json_extract(raw, '$.carbs_g')) AS INTEGER)   AS carbs_g,
             CAST(SUM(json_extract(raw, '$.fat_g')) AS INTEGER)     AS fat_g
      FROM records WHERE kind = 'meal' AND day = ?
    `).get(mealDay);

    return { logged: meal, day: mealDay, day_totals: totals };
  }

  function deleteMeal({ id } = {}) {
    if (!id) throw new Error('deleteMeal requires an id.');
    const result = db.prepare("DELETE FROM records WHERE kind = 'meal' AND id = ?").run(String(id));
    return { deleted: result.changes > 0, id };
  }

  function getMeals({ startDate, endDate } = {}) {
    const end = endDate || localDayNow();
    const start = startDate || end;
    const rows = db.prepare("SELECT day, raw FROM records WHERE kind = 'meal' AND day BETWEEN ? AND ? ORDER BY day DESC, start DESC")
      .all(start, end);
    return rows.map(r => ({ day: r.day, ...JSON.parse(r.raw) }));
  }

  function saveRecipe(args = {}) {
    const { name, calories, protein_g, carbs_g, fat_g, notes } = args;
    if (!name) throw new Error('Recipe needs a name.');
    const recipe = {
      name: String(name),
      calories: num(calories),
      protein_g: num(protein_g),
      carbs_g: num(carbs_g),
      fat_g: num(fat_g),
      per: 'serving',
      notes: notes || null,
      saved_at: new Date().toISOString()
    };
    upsertStmt.run('recipe', slug(name), null, null, null, recipe.saved_at, JSON.stringify(recipe), new Date().toISOString());
    return { saved: recipe, id: slug(name) };
  }

  function listRecipes() {
    const rows = db.prepare("SELECT id, raw FROM records WHERE kind = 'recipe' ORDER BY id").all();
    return rows.map(r => ({ id: r.id, ...JSON.parse(r.raw) }));
  }

  function exportMarkdown({ days = 30 } = {}) {
    const endDate = todayIso();
    const startDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const daily = getDailySummaries({ startDate, endDate });

    const lines = [];
    lines.push(`# WHOOP summary — ${startDate} to ${endDate}`);
    lines.push('');
    lines.push(`${daily.length} days of data. Generated ${new Date().toISOString()}.`);
    lines.push('');
    lines.push('| Day | Recovery % | HRV ms | RHR | Strain | Sleep h | Cal out | Cal in | Protein g | Workouts |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const d of daily) {
      const workouts = d.workouts.map(w => `${w.sport} (${w.strain ?? '-'})`).join(', ') || '—';
      lines.push(`| ${d.day} | ${d.recovery_score ?? '—'} | ${d.hrv_ms ?? '—'} | ${d.rhr ?? '—'} | ${d.strain ?? '—'} | ${d.sleep_hours ?? '—'} | ${d.calories ?? '—'} | ${d.calories_in ?? '—'} | ${d.protein_g ?? '—'} | ${workouts} |`);
    }
    lines.push('');
    lines.push('## Trends');
    for (const metric of ['recovery_score', 'hrv_ms', 'rhr', 'strain', 'sleep_hours', 'calories_in', 'protein_g']) {
      const t = getTrends({ metric, days });
      if (!t.summary) continue;
      lines.push(`- **${t.label}**: latest ${t.summary.latest}, avg ${t.summary.average} (min ${t.summary.min}, max ${t.summary.max}), trending ${t.summary.direction}`);
    }
    return lines.join('\n');
  }

  function status() {
    const byKind = db.prepare('SELECT kind, COUNT(*) AS n, MIN(day) AS earliest, MAX(day) AS latest FROM records GROUP BY kind').all();
    return {
      db_file: DB_FILE,
      last_sync_at: getMeta('last_sync_at'),
      total_records: totalRecords(),
      by_kind: byKind
    };
  }

  return {
    sync, ensureFresh, getDailySummaries, getTrends, exportMarkdown, status,
    logMeal, deleteMeal, getMeals, saveRecipe, listRecipes
  };
}
