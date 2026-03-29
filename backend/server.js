import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { dbPromise } from './src/db.js';
import {
  googleOAuthSourceUrl,
  taskMatchesActiveCalendar,
  resolveActiveCalendarSource,
} from './src/calendarSource.js';
import * as AI from './src/ai.js';
import {
  fetchGoogleCalendarEvents,
  fetchGoogleCalendarEventsWithAccessToken,
  fetchGoogleCalendarEventsWithRefreshToken,
} from './src/googleCalendar.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootEnvFile = path.join(__dirname, '../.env');
const frontendEnvFile = path.join(__dirname, '../frontend/.env');
const frontendDistDir = path.join(__dirname, '../frontend/dist');
const frontendIndexFile = path.join(frontendDistDir, 'index.html');
const hasFrontendBuild = fs.existsSync(frontendIndexFile);
const calendarImportsDir = path.join(__dirname, 'imports', 'generated');
const goalEventSearchesDir = path.join(__dirname, 'imports', 'generated');

// Load env: repo root first (shared), then optional frontend/.env (Vite-style names).
dotenv.config({ path: rootEnvFile });
dotenv.config({ path: frontendEnvFile });
dotenv.config(); // cwd fallback (e.g. backend/.env)

const app = express();
const PORT = 3001;

// Supabase JS auth.validateUserToken expects the project URL + anon (publishable) key.
// Support common .env spellings: SUPABASE_ANON_KEY, SUPABASE_KEY, VITE_SUPABASE_*.
const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  '';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  '';

const supabase = SUPABASE_URL && SUPABASE_ANON_KEY
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

app.use(cors());
app.use(bodyParser.json({ limit: '10mb' }));

if (hasFrontendBuild) {
  app.use(express.static(frontendDistDir));
}

fs.mkdirSync(calendarImportsDir, { recursive: true });
fs.mkdirSync(goalEventSearchesDir, { recursive: true });

const PLANNER_URL = (process.env.HANDALL_PLANNER_URL || 'http://127.0.0.1:8011').replace(/\/$/, '');
const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY || '';
const GOALS_FIRECRAWL_MAX_RESULTS_PER_USE = 25;

async function postPlanner(subPath, body) {
  const res = await fetch(`${PLANNER_URL}${subPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function assignmentExternalKeyForRow(task) {
  if (task?.external_id && String(task.external_id).trim()) return String(task.external_id).trim();
  return `handall-db-${task.id}`;
}

async function loadPlanningItemsForPlanner(db, uid) {
  const rows = await db.all(
    `SELECT * FROM ai_planning_items WHERE user_id = ? ORDER BY item_type, assignment_external_id, sort_order, id`,
    uid,
  );
  const assignment_work_units = [];
  const goal_work_units = [];
  for (const row of rows) {
    if (row.item_type === 'assignment_subtask') {
      assignment_work_units.push({
        id: String(row.id),
        assignment_id: row.assignment_external_id || '',
        assignment_title: row.assignment_title || '',
        title: row.title,
        description: row.description || '',
        estimated_minutes: row.estimated_minutes,
        sort_order: row.sort_order,
        due_iso: row.due_iso,
      });
    } else if (row.item_type === 'goal_task') {
      goal_work_units.push({
        id: String(row.id),
        title: row.title,
        description: row.description || '',
        estimated_minutes: row.estimated_minutes,
        side_goal: row.side_goal || '',
        sort_order: row.sort_order,
      });
    }
  }
  return { assignment_work_units, goal_work_units };
}

// Helper to get DB
const getDB = () => dbPromise;

function parseAiMetaColumn(raw) {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function taskRowToApiPayload(t) {
  const typ = t.type ? t.type.toLowerCase() : 'working';
  const xp =
    typ === 'working' ? 50 : typ === 'goal' ? 30 : 10;
  const o = {
    id: t.external_id || t.id.toString(),
    db_id: t.id,
    title: t.title,
    description: t.description,
    start: t.start_time,
    end: t.end_time,
    type: typ,
    sourceUrl: t.source_url || undefined,
    plannerSourceUrl: t.planner_source_url || undefined,
    completed: t.status === 'Completed',
    xpValue: xp,
  };
  const am = parseAiMetaColumn(t.ai_meta);
  if (am) o.aiMeta = am;
  return o;
}

function mapTaskRowToApi(t) {
  return taskRowToApiPayload(t);
}

/** Replace ai_planning_items subtasks for one assignment; avoids duplicates. */
async function replaceAssignmentSubtasks(db, uid, taskRow, rawSubtasks) {
  const key = assignmentExternalKeyForRow(taskRow);
  await db.run(
    'DELETE FROM ai_planning_items WHERE user_id = ? AND item_type = ? AND assignment_external_id = ?',
    uid,
    'assignment_subtask',
    key,
  );
  const inserted = [];
  for (const st of Array.isArray(rawSubtasks) ? rawSubtasks : []) {
    const title = st.title != null ? String(st.title).trim() : '';
    if (!title) continue;
    const em = Number.isFinite(Number(st.estimated_minutes)) ? Math.round(Number(st.estimated_minutes)) : 45;
    const sortOrder = Number.isFinite(Number(st.sort_order)) ? Math.round(Number(st.sort_order)) : inserted.length;
    const desc = st.description != null ? String(st.description) : '';
    const rat =
      st.rationale != null && String(st.rationale).trim()
        ? String(st.rationale).trim().slice(0, 2000)
        : null;
    const r = await db.run(
      `INSERT INTO ai_planning_items (user_id, item_type, assignment_external_id, assignment_title, side_goal, title, description, estimated_minutes, sort_order, due_iso, rationale)
       VALUES (?, 'assignment_subtask', ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      uid,
      key,
      taskRow.title,
      title,
      desc || null,
      Math.max(15, Math.min(240, em)),
      sortOrder,
      taskRow.start_time,
      rat,
    );
    inserted.push({
      id: r.lastID,
      title,
      description: desc,
      estimated_minutes: Math.max(15, Math.min(240, em)),
      sort_order: sortOrder,
      assignment_external_id: key,
    });
  }
  return { assignment_external_id: key, inserted };
}

function contentHashForTaskRow(row) {
  const h = createHash('sha256');
  h.update(String(row.title || ''));
  h.update('\n');
  h.update(String(row.description || ''));
  h.update('\n');
  h.update(String(row.start_time || ''));
  h.update('\n');
  h.update(String(row.end_time || ''));
  return h.digest('hex');
}

function goalsHashFromList(goals, motivation) {
  const h = createHash('sha256');
  h.update([...goals].sort().join('|'));
  h.update('\n');
  h.update(String(Math.max(0, Math.min(100, Math.round(Number(motivation) || 50)))));
  return h.digest('hex');
}

function mapClassificationToTaskType(cls) {
  const c = String(cls || '').toLowerCase();
  if (c === 'assignment_deadline') return 'assignment';
  if (c === 'optional_personal') return 'flexible';
  if (c === 'protected_fixed') return 'fixed';
  return 'external';
}

async function classifyEventsAndPersist(db, uid, bodyEvents) {
  const out = {
    updated: 0,
    cache_hits: 0,
    llm_batches: 0,
    error: null,
    samples: [],
  };
  if (!Array.isArray(bodyEvents) || bodyEvents.length === 0) return out;

  const { activeUrl } = await resolveActiveCalendarSource(db, uid);
  console.log(
    '[handall:calendar] classifyEvents user=%s active_source=%s events=%s',
    uid,
    activeUrl || '(none)',
    bodyEvents.length,
  );
  if (!activeUrl) {
    out.error = 'No active calendar source — connect Google or import an .ics calendar in Settings.';
    return out;
  }

  const needLlm = [];

  for (const ev of bodyEvents) {
    const ext = ev && ev.id != null ? String(ev.id).trim() : '';
    if (!ext) continue;
    const row = await db.get('SELECT * FROM tasks WHERE user_id = ? AND external_id = ?', uid, ext);
    if (!row) continue;
    if (!taskMatchesActiveCalendar(row, activeUrl)) {
      continue;
    }
    const ch = contentHashForTaskRow(row);
    const cached = await db.get(
      'SELECT * FROM ai_cache_event_class WHERE user_id = ? AND external_key = ?',
      uid,
      ext,
    );
    if (cached && cached.content_hash === ch) {
      out.cache_hits += 1;
      const mapped = mapClassificationToTaskType(cached.classification);
      const meta = {
        classification: cached.classification,
        confidence: cached.confidence,
        subtype: cached.subtype,
        reason: cached.reason,
        source: 'cache',
      };
      await db.run('UPDATE tasks SET type = ?, ai_meta = ? WHERE id = ?', mapped, JSON.stringify(meta), row.id);
      out.updated += 1;
      continue;
    }
    needLlm.push({
      id: ext,
      title: row.title,
      description: row.description || '',
      start: row.start_time,
      end: row.end_time,
    });
  }

  for (let i = 0; i < needLlm.length; i += 28) {
    const chunk = needLlm.slice(i, i + 28);
    let plannerRes;
    try {
      plannerRes = await postPlanner('/ai/classify-events', { events: chunk });
    } catch (e) {
      console.error('classify-events:', e);
      out.error = e instanceof Error ? e.message : String(e);
      break;
    }
    const { ok, data } = plannerRes;
    if (!ok || !data || data.success === false) {
      out.error = (data && data.error) || 'Classification request failed';
      break;
    }
    out.llm_batches += 1;
    const results = Array.isArray(data.results) ? data.results : [];
    for (const r of results) {
      if (!r || r.id == null) continue;
      const row = await db.get('SELECT * FROM tasks WHERE user_id = ? AND external_id = ?', uid, String(r.id));
      if (!row) continue;
      if (!taskMatchesActiveCalendar(row, activeUrl)) {
        continue;
      }
      const ch = contentHashForTaskRow(row);
      const mapped = r.mapped_task_type || mapClassificationToTaskType(r.classification);
      const meta = {
        classification: r.classification,
        confidence: r.confidence,
        subtype: r.subtype,
        reason: r.reason,
        source: 'openai',
      };
      await db.run('UPDATE tasks SET type = ?, ai_meta = ? WHERE id = ?', mapped, JSON.stringify(meta), row.id);
      await db.run('DELETE FROM ai_cache_event_class WHERE user_id = ? AND external_key = ?', uid, String(r.id));
      await db.run(
        `INSERT INTO ai_cache_event_class (user_id, external_key, content_hash, classification, confidence, subtype, reason, raw_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
        uid,
        String(r.id),
        ch,
        String(r.classification || 'unclear'),
        r.confidence != null ? Number(r.confidence) : null,
        r.subtype || null,
        r.reason || null,
        JSON.stringify(r),
      );
      out.updated += 1;
      if (out.samples.length < 8) {
        out.samples.push({ id: r.id, classification: r.classification, type: mapped });
      }
    }
  }

  return out;
}

const BATCH_ASSIGNMENT_BREAKDOWN_SIZE = 10;

async function runBatchAssignmentBreakdown(db, uid, taskRows, motivation) {
  const assignment_keys = [];
  let subtasks_inserted = 0;
  let batches = 0;
  let cache_hits = 0;

  const needLlm = [];
  for (const row of taskRows) {
    const key = assignmentExternalKeyForRow(row);
    const ch = contentHashForTaskRow(row);
    const cached = await db.get(
      'SELECT * FROM ai_cache_assignment WHERE user_id = ? AND assignment_key = ? AND content_hash = ?',
      uid,
      key,
      ch,
    );
    if (cached && cached.subtasks_json) {
      let raw = [];
      try {
        raw = JSON.parse(cached.subtasks_json);
      } catch {
        raw = [];
      }
      await replaceAssignmentSubtasks(db, uid, row, raw);
      subtasks_inserted += Array.isArray(raw) ? raw.length : 0;
      assignment_keys.push(key);
      cache_hits += 1;
      continue;
    }
    needLlm.push(row);
  }

  for (let i = 0; i < needLlm.length; i += BATCH_ASSIGNMENT_BREAKDOWN_SIZE) {
    const chunk = needLlm.slice(i, i + BATCH_ASSIGNMENT_BREAKDOWN_SIZE);
    const payload = {
      assignments: chunk.map((row) => ({
        assignment_key: assignmentExternalKeyForRow(row),
        title: row.title,
        description: row.description || '',
        due_date_iso: row.start_time,
      })),
      motivation,
    };

    let plannerRes;
    try {
      plannerRes = await postPlanner('/ai/assignment-subtasks-batch', payload);
    } catch (netErr) {
      console.error('Planner unreachable (batch subtasks):', netErr);
      throw new Error('Planner service unreachable for batch assignment breakdown');
    }
    const { ok, data } = plannerRes;
    if (!ok || !data || data.success === false) {
      throw new Error(
        (data && data.error) || 'Batch assignment breakdown failed',
      );
    }

    const results = Array.isArray(data.results) ? data.results : [];
    batches += 1;
    const byKey = new Map();
    for (const entry of results) {
      if (!entry || entry.assignment_key == null) continue;
      const k = String(entry.assignment_key);
      byKey.set(k, entry.subtasks);
    }

    for (const row of chunk) {
      const key = assignmentExternalKeyForRow(row);
      const raw = byKey.get(key) || [];
      await replaceAssignmentSubtasks(db, uid, row, raw);
      subtasks_inserted += Array.isArray(raw) ? raw.length : 0;
      assignment_keys.push(key);
      const ch = contentHashForTaskRow(row);
      await db.run('DELETE FROM ai_cache_assignment WHERE user_id = ? AND assignment_key = ?', uid, key);
      await db.run(
        `INSERT INTO ai_cache_assignment (user_id, assignment_key, content_hash, subtasks_json, meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`,
        uid,
        key,
        ch,
        JSON.stringify(raw),
        JSON.stringify({ motivation }),
      );
    }
  }

  return { assignment_keys, subtasks_inserted, batches, cache_hits };
}

async function maybeRegenerateGoalTasksWithCache(db, uid, motivation) {
  const user = await db.get('SELECT * FROM users WHERE id = ?', uid);
  const sideGoals = sideGoalsListFromUserRow(user);
  if (sideGoals.length === 0) {
    await db.run('DELETE FROM ai_planning_items WHERE user_id = ? AND item_type = ?', uid, 'goal_task');
    return { skipped: true, reason: 'no_goals', cache: false };
  }
  const gh = goalsHashFromList(sideGoals, motivation);
  const cached = await db.get('SELECT * FROM ai_cache_goals WHERE user_id = ?', uid);
  if (cached && cached.goals_hash === gh && cached.tasks_json) {
    let tasks = [];
    try {
      tasks = JSON.parse(cached.tasks_json);
    } catch {
      tasks = [];
    }
    await db.run('DELETE FROM ai_planning_items WHERE user_id = ? AND item_type = ?', uid, 'goal_task');
    for (const st of tasks) {
      const title = st.title != null ? String(st.title).trim() : '';
      if (!title) continue;
      const em = Number.isFinite(Number(st.estimated_minutes)) ? Math.round(Number(st.estimated_minutes)) : 40;
      const sortOrder = Number.isFinite(Number(st.sort_order)) ? Math.round(Number(st.sort_order)) : 0;
      const desc = st.description != null ? String(st.description) : '';
      const sg = st.side_goal != null ? String(st.side_goal).trim() : '';
      await db.run(
        `INSERT INTO ai_planning_items (user_id, item_type, assignment_external_id, assignment_title, side_goal, title, description, estimated_minutes, sort_order, due_iso)
         VALUES (?, 'goal_task', NULL, NULL, ?, ?, ?, ?, ?, NULL)`,
        uid,
        sg || null,
        title,
        desc || null,
        Math.max(15, Math.min(120, em)),
        sortOrder,
      );
    }
    return { skipped: true, reason: 'cache_hit', cache: true, count: tasks.length };
  }

  await db.run('DELETE FROM ai_planning_items WHERE user_id = ? AND item_type = ?', uid, 'goal_task');

  let plannerRes;
  try {
    plannerRes = await postPlanner('/ai/goal-tasks', {
      side_goals: sideGoals,
      motivation,
    });
  } catch (netErr) {
    console.error('Planner unreachable (goal tasks):', netErr);
    return { skipped: false, error: 'Planner unreachable', cache: false };
  }
  const { ok, data } = plannerRes;
  if (!ok || !data || data.success === false) {
    return { skipped: false, error: (data && data.error) || 'goal tasks failed', cache: false };
  }
  const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
  for (const st of rawTasks) {
    const title = st.title != null ? String(st.title).trim() : '';
    if (!title) continue;
    const em = Number.isFinite(Number(st.estimated_minutes)) ? Math.round(Number(st.estimated_minutes)) : 40;
    const sortOrder = Number.isFinite(Number(st.sort_order)) ? Math.round(Number(st.sort_order)) : 0;
    const desc = st.description != null ? String(st.description) : '';
    const sg = st.side_goal != null ? String(st.side_goal).trim() : '';
    await db.run(
      `INSERT INTO ai_planning_items (user_id, item_type, assignment_external_id, assignment_title, side_goal, title, description, estimated_minutes, sort_order, due_iso)
       VALUES (?, 'goal_task', NULL, NULL, ?, ?, ?, ?, ?, NULL)`,
      uid,
      sg || null,
      title,
      desc || null,
      Math.max(15, Math.min(120, em)),
      sortOrder,
    );
  }

  await db.run('DELETE FROM ai_cache_goals WHERE user_id = ?', uid);
  await db.run(
    `INSERT INTO ai_cache_goals (user_id, goals_hash, tasks_json, updated_at) VALUES (?, ?, ?, datetime('now'))`,
    uid,
    gh,
    JSON.stringify(rawTasks),
  );

  return { skipped: false, cache: false, count: rawTasks.length };
}

async function runUnifiedCalendarPipeline(db, uid, bodyEvents, timezone, motivation) {
  const { activeUrl } = await resolveActiveCalendarSource(db, uid);
  console.log(
    '[handall:calendar] unifiedPipeline user=%s active_source=%s',
    uid,
    activeUrl || '(none)',
  );

  const classification =
    Array.isArray(bodyEvents) && bodyEvents.length > 0
      ? await classifyEventsAndPersist(db, uid, bodyEvents)
      : { updated: 0, cache_hits: 0, llm_batches: 0, error: null, samples: [] };

  const assignmentRows = [];
  if (Array.isArray(bodyEvents) && bodyEvents.length > 0 && activeUrl) {
    const ids = bodyEvents.filter((e) => e && e.id != null).map((e) => String(e.id));
    if (ids.length > 0) {
      const ph = ids.map(() => '?').join(',');
      const rows = await db.all(
        `SELECT * FROM tasks WHERE user_id = ? AND external_id IN (${ph})`,
        uid,
        ...ids,
      );
      for (const row of rows) {
        const t = String(row.type || '').toLowerCase();
        const st = String(row.status || '').toLowerCase();
        if (t === 'assignment' && st !== 'completed' && taskMatchesActiveCalendar(row, activeUrl)) {
          assignmentRows.push(row);
        }
      }
    }
  }

  const breakdown = {
    assignment_count: assignmentRows.length,
    assignment_keys: [],
    subtasks_inserted: 0,
    batches: 0,
    cache_hits: 0,
    error: null,
  };

  if (assignmentRows.length > 0) {
    try {
      const batchResult = await runBatchAssignmentBreakdown(db, uid, assignmentRows, motivation);
      breakdown.assignment_keys = batchResult.assignment_keys;
      breakdown.subtasks_inserted = batchResult.subtasks_inserted;
      breakdown.batches = batchResult.batches;
      breakdown.cache_hits = batchResult.cache_hits;
    } catch (be) {
      console.error('Bulk import assignment breakdown:', be);
      breakdown.error = be instanceof Error ? be.message : String(be);
    }
  }

  const goals = await maybeRegenerateGoalTasksWithCache(db, uid, motivation);

  let rebalance = null;
  const rb = await runScheduleRebalanceCore(db, uid, {
    horizon_days: 7,
    timezone,
    motivation,
  });
  if (rb.ok) {
    rebalance = rb.data;
  } else {
    rebalance = {
      success: false,
      soft: true,
      error: rb.error,
      detail: rb.detail,
      user: rb.user,
    };
  }

  return { classification, breakdown, goals, rebalance };
}

/**
 * Shared planner rebalance (writes suggested tasks to SQLite).
 * @returns {Promise<{ok:true, data:object}|{ok:false, status:number, error:string, user?:object}>}
 */
async function runScheduleRebalanceCore(db, uid, options = {}) {
  const user = await db.get('SELECT * FROM users WHERE id = ?', uid);
  if (!user) {
    return { ok: false, status: 404, error: 'User not found' };
  }

  const resolved = await resolveActiveCalendarSource(db, uid);
  const activeUrl = resolved.activeUrl;
  console.log(
    '[handall:calendar] rebalance user=%s active_source=%s resolution=%s',
    uid,
    activeUrl || '(none)',
    resolved.source,
  );
  if (!activeUrl) {
    const fresh = await getUserWithCalendarSources(uid);
    return {
      ok: false,
      status: 400,
      error:
        'No active calendar source. Import an .ics file in Settings or connect Google Calendar, then select which calendar to use.',
      user: fresh,
      detail: 'Set active_calendar_source_url or add a calendar source.',
    };
  }

  let motivation = Number.isFinite(Number(user.motivation)) ? Number(user.motivation) : 50;
  if (options.motivation !== undefined && options.motivation !== null) {
    const n = Number(options.motivation);
    if (Number.isFinite(n)) motivation = Math.max(0, Math.min(100, Math.round(n)));
  }
  await db.run('UPDATE users SET motivation = ? WHERE id = ?', motivation, uid);

  const horizonDays = Math.max(3, Math.min(14, parseInt(String(options.horizon_days), 10) || 7));
  const timezone =
    typeof options.timezone === 'string' && options.timezone.trim()
      ? options.timezone.trim()
      : 'UTC';

  const now = new Date();
  const horizon = new Date(now.getTime() + horizonDays * 86400000);
  const nowIso = now.toISOString();
  const horizonIso = horizon.toISOString();

  const allRowsRaw = await db.all(
    `SELECT * FROM tasks WHERE user_id = ? AND end_time >= ? AND start_time <= ? ORDER BY start_time ASC`,
    uid,
    nowIso,
    horizonIso,
  );
  const allRows = allRowsRaw.filter((row) => taskMatchesActiveCalendar(row, activeUrl));
  console.log(
    '[handall:calendar] rebalance filtered_tasks horizon=%s/%s',
    allRows.length,
    allRowsRaw.length,
  );
  const assignmentSourceUrlById = new Map();
  for (const row of allRows) {
    const rowType = (row.type || '').toLowerCase();
    const rowExternalId = row.external_id ? String(row.external_id) : '';
    if (rowType === 'assignment' && rowExternalId && row.source_url) {
      assignmentSourceUrlById.set(rowExternalId, row.source_url);
    }
  }

  const currentEvents = [];
  for (const row of allRows) {
    const rowType = (row.type || 'working').toLowerCase();
    const rowStatus = (row.status || '').toLowerCase();
    if (['working', 'goal', 'freetime', 'free'].includes(rowType) && rowStatus !== 'completed') {
      continue;
    }
    currentEvents.push({
      id: row.external_id || String(row.id),
      title: row.title,
      description: row.description || '',
      start: row.start_time,
      end: row.end_time,
      type: rowType,
      completed: rowStatus === 'completed',
      sourceUrl: row.source_url,
    });
  }

  const sideGoals = sideGoalsListFromUserRow(user);
  const { assignment_work_units, goal_work_units } = await loadPlanningItemsForPlanner(db, uid);

  let scheduling_prefs = {};
  try {
    const raw = user.scheduling_prefs_json;
    if (typeof raw === 'string' && raw.trim()) {
      scheduling_prefs = JSON.parse(raw);
    }
  } catch (_) {
    scheduling_prefs = {};
  }

  const planPayload = {
    user_id: String(uid),
    name: user.username || 'Student',
    timezone,
    wake_time: user.wake_time || '07:00',
    sleep_time: user.sleep_time || '23:00',
    side_goals: sideGoals,
    motivation,
    horizon_days: horizonDays,
    events: currentEvents,
    assignments: [],
    assignment_work_units,
    goal_work_units,
    scheduling_prefs,
  };

  let planRes;
  try {
    planRes = await fetch(`${PLANNER_URL}/plan-week`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(planPayload),
    });
  } catch (netErr) {
    console.error('Planner fetch failed:', netErr);
    const fresh = await getUserWithCalendarSources(uid);
    return {
      ok: false,
      status: 503,
      error: 'Planner service unavailable',
      user: fresh,
      detail: 'Start the Python AI backend on port 8011. Motivation was saved.',
    };
  }

  const planData = await planRes.json().catch(() => ({}));
  if (!planRes.ok || !planData.success) {
    const fresh = await getUserWithCalendarSources(uid);
    return {
      ok: false,
      status: 503,
      error: planData.error || `Planner returned ${planRes.status}`,
      user: fresh,
    };
  }

  await db.run(
    `DELETE FROM tasks
     WHERE user_id = ?
       AND start_time >= ?
       AND start_time <= ?
       AND lower(type) IN ('working', 'goal', 'freetime', 'free')
       AND lower(COALESCE(status, '')) != 'completed'
       AND (COALESCE(source_url, '') = ? OR COALESCE(planner_source_url, '') = ?)`,
    uid,
    nowIso,
    horizonIso,
    activeUrl,
    activeUrl,
  );

  const suggested = planData.suggested_tasks || [];
  for (const task of suggested) {
    const ttype = normalizePlannerTaskType(task.type);
    let plannerSourceUrl = null;
    if (ttype === 'working' && typeof task.id === 'string') {
      const assignmentIdMatch = task.id.match(/^(.*?)-(?:sub-[^-]+-w\d+|working-\d+)$/);
      const assignmentId = assignmentIdMatch?.[1];
      if (assignmentId && assignmentSourceUrlById.has(assignmentId)) {
        plannerSourceUrl = assignmentSourceUrlById.get(assignmentId);
      }
    }
    if (!plannerSourceUrl) {
      plannerSourceUrl = activeUrl;
    }
    await db.run(
      `INSERT INTO tasks (user_id, external_id, title, description, start_time, end_time, type, planner_source_url, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Accepted')`,
      uid,
      task.id || null,
      task.title,
      task.description || null,
      task.start,
      task.end,
      ttype,
      plannerSourceUrl,
    );
  }

  const tasksAll = await db.all('SELECT * FROM tasks WHERE user_id = ? ORDER BY start_time ASC', uid);
  const tasks = tasksAll.filter((t) => taskMatchesActiveCalendar(t, activeUrl));
  return {
    ok: true,
    data: {
      success: true,
      motivation,
      inserted: suggested.length,
      assignments: planData.assignments || [],
      meta: planData.meta || {},
      tasks: tasks.map(mapTaskRowToApi),
    },
  };
}

function parseSideGoalsJson(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((g) => typeof g === 'string' && g.trim());
  } catch {
    return [];
  }
}

function shapeUserForApi(user, calendarUrls) {
  if (!user) return user;
  let sideGoals = parseSideGoalsJson(user.side_goals_json);
  if (sideGoals.length === 0 && user.side_goal && String(user.side_goal).trim()) {
    sideGoals = [String(user.side_goal).trim()];
  }
  const motivation = Number.isFinite(Number(user.motivation))
    ? Math.max(0, Math.min(100, Number(user.motivation)))
    : 50;
  return {
    ...user,
    calendar_urls: calendarUrls,
    side_goals: sideGoals,
    side_goal: sideGoals[0] ?? '',
    motivation,
  };
}

async function getUserWithCalendarSources(localUserId) {
  const db = await getDB();
  const user = await db.get('SELECT * FROM users WHERE id = ?', localUserId);
  const calendarSources = await db.all(
    'SELECT url FROM calendar_sources WHERE user_id = ? ORDER BY id ASC',
    localUserId
  );
  const resolved = await resolveActiveCalendarSource(db, localUserId);
  const stored = String(user?.active_calendar_source_url || '').trim();
  const canonical = (resolved.activeUrl || '').trim();
  // Persist canonical active URL when empty, stale (deleted source), or out of sync with resolution.
  if (canonical && stored !== canonical) {
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', canonical, localUserId);
    user.active_calendar_source_url = canonical;
    console.log(
      '[handall:calendar] user=%s active_sync stored=%s -> canonical=%s resolution=%s',
      localUserId,
      stored || '(empty)',
      canonical,
      resolved.source
    );
  } else if (!canonical && stored) {
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', '', localUserId);
    user.active_calendar_source_url = '';
    console.log(
      '[handall:calendar] user=%s active_clear stale_stored=%s resolution=%s',
      localUserId,
      stored,
      resolved.source
    );
  }
  const shapedUser = shapeUserForApi(user, calendarSources.map((source) => source.url));
  return shapedUser
    ? {
        ...shapedUser,
        google_calendar_connected: !!user?.google_calendar_connected,
        active_calendar_source_url: resolved.activeUrl || '',
        active_calendar_resolution: resolved.source,
      }
    : shapedUser;
}

function sideGoalsListFromUserRow(user) {
  if (!user) return [];
  const fromJson = parseSideGoalsJson(user.side_goals_json);
  if (fromJson.length) return fromJson;
  if (user.side_goal && String(user.side_goal).trim()) return [String(user.side_goal).trim()];
  return [];
}

function buildCalendarSyncRange(start, end) {
  const startDate = start ? new Date(start) : new Date();
  const endDate = end ? new Date(end) : new Date();

  if (!start) {
    startDate.setDate(startDate.getDate() - 7);
  }
  if (!end) {
    endDate.setDate(endDate.getDate() + 90);
  }

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    throw new Error('Invalid start or end date');
  }

  if (endDate <= startDate) {
    throw new Error('The end date must be after the start date');
  }

  return {
    start: startDate.toISOString(),
    end: endDate.toISOString(),
  };
}

async function clearGeneratedScheduleCore(db, userId) {
  const generatedTypes = ['working', 'goal', 'freetime', 'free'];
  const placeholders = generatedTypes.map(() => '?').join(', ');

  const taskResult = await db.run(
    `DELETE FROM tasks
     WHERE user_id = ?
       AND lower(type) IN (${placeholders})
       AND lower(COALESCE(status, '')) != 'completed'`,
    userId,
    ...generatedTypes
  );
  const planningResult = await db.run(
    'DELETE FROM ai_planning_items WHERE user_id = ?',
    userId
  );

  return {
    deletedTasks: Number(taskResult?.changes || 0),
    deletedPlanningItems: Number(planningResult?.changes || 0),
  };
}

function normalizeFirecrawlSearchResult(item, kind, goal = null) {
  const metadata = item?.metadata || {};
  return {
    title: item?.title || metadata?.title || 'Untitled result',
    description: item?.description || metadata?.description || '',
    url: item?.url || metadata?.url || metadata?.sourceURL || '',
    kind,
    goal,
  };
}

function dedupeFirecrawlResults(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.url}::${item.title}`.toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function safeSnapshotStem(input, fallback = 'snapshot') {
  return String(input || '')
    .replace(/^file:\/\//, '')
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || fallback;
}

async function persistGoalEventSearchSnapshot({
  db,
  userId,
  location,
  country,
  goals,
  payload,
}) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLocation = safeSnapshotStem(location, 'goal-events');
  const fileName = `${timestamp}-${safeLocation}-goal-events.json`;
  const relativePath = path.join('backend', 'imports', 'generated', fileName);
  const absolutePath = path.join(goalEventSearchesDir, fileName);

  fs.writeFileSync(absolutePath, JSON.stringify(payload, null, 2), 'utf8');

  const result = await db.run(
    `INSERT INTO goal_event_searches (user_id, location, country, goals_json, file_path, payload_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    userId,
    location,
    country,
    JSON.stringify(goals || []),
    relativePath,
    JSON.stringify(payload),
  );

  return {
    searchId: result?.lastID ?? result?.lastInsertRowid,
    filePath: relativePath,
  };
}

async function searchFirecrawlEvents({ query, location, country = 'US', limit = 5 }) {
  if (!FIRECRAWL_API_KEY) {
    throw new Error('FIRECRAWL_API_KEY is not configured on the server.');
  }

  const response = await fetch('https://api.firecrawl.dev/v2/search', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${FIRECRAWL_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      limit,
      location,
      country,
      timeout: 45000,
      ignoreInvalidURLs: true,
      sources: ['web'],
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) {
    throw new Error(
      data?.error ||
        data?.message ||
        `Firecrawl search failed (${response.status})`,
    );
  }

  return Array.isArray(data?.data?.web) ? data.data.web : [];
}

async function getOrCreateLocalUser(authUser) {
  const db = await getDB();
  console.log('Fetching/Creating user for auth_id:', authUser.id);

  let user = await db.get('SELECT * FROM users WHERE auth_user_id = ?', authUser.id);

  if (!user) {
    const username = authUser.email || authUser.user_metadata?.full_name || 'Student';
    console.log('Creating new user:', username);
    const result = await db.run(
      'INSERT INTO users (auth_user_id, username, xp, level) VALUES (?, ?, 0, 0)',
      authUser.id,
      username
    );
    // sqlite/sqlite3 promise wrappers sometimes omit lastID; never trust it alone.
    const lastId = result?.lastID ?? result?.lastInsertRowid;
    if (lastId != null && Number.isFinite(Number(lastId))) {
      user = await db.get('SELECT * FROM users WHERE id = ?', Number(lastId));
    }
    if (!user) {
      user = await db.get('SELECT * FROM users WHERE auth_user_id = ?', authUser.id);
    }
  }

  return user;
}

async function requireAuth(req, res, next) {
  if (!supabase) {
    console.error('Supabase not configured');
    return res.status(500).json({ error: 'Supabase is not configured on the server' });
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing auth token' });
  }

  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      console.error('Auth error:', error);
      return res.status(401).json({ error: 'Invalid or expired auth token' });
    }

    req.authUser = data.user;
    const localUser = await getOrCreateLocalUser(data.user);
    if (!localUser?.id) {
      console.error('No local user row after getOrCreate for auth id:', data.user.id);
      return res.status(500).json({ error: 'Failed to load or create your profile' });
    }
    
    // Ensure the ID is a Number (SQLite can return BigInt)
    req.localUser = {
      ...localUser,
      id: typeof localUser.id === 'bigint' ? Number(localUser.id) : Number(localUser.id)
    };
    next();
  } catch (err) {
    console.error('Server auth error:', err);
    res.status(500).json({ error: 'Internal server error during auth' });
  }
}

/**
 * Browser → FastAPI (chat, plan-week, profile/sync, etc.).
 * Dev: Vite proxies /agent-api → 8011. Production (static from Express): this route is required
 * unless the client sets VITE_AGENT_API_URL to an absolute URL.
 */
app.use('/agent-api', async (req, res) => {
  try {
    const rest = (req.originalUrl || '').slice('/agent-api'.length) || '/';
    const pathPart = rest.startsWith('/') ? rest : `/${rest}`;
    const targetUrl = `${PLANNER_URL}${pathPart}`;
    const headers = { Accept: req.headers.accept || 'application/json' };
    if (req.headers['content-type']) {
      headers['Content-Type'] = req.headers['content-type'];
    }
    const init = { method: req.method, headers };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.body !== undefined && req.body !== null) {
        init.body =
          typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        if (!headers['Content-Type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
    }
    const fr = await fetch(targetUrl, init);
    const text = await fr.text();
    res.status(fr.status);
    const ct = fr.headers.get('content-type');
    if (ct) {
      res.setHeader('Content-Type', ct);
    }
    res.send(text);
  } catch (err) {
    console.error('agent-api proxy:', err);
    res.status(502).json({
      response:
        'Could not reach the AI service. Start the Python app on port 8011 (see npm run dev:ai / install-all).',
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, node: process.version, hasFetch: typeof fetch === 'function' });
});

app.get('/api/public/config', (req, res) => {
  res.json({
    supabaseUrl: SUPABASE_URL || '',
    supabaseAnonKey: SUPABASE_ANON_KEY || ''
  });
});

app.use('/api', requireAuth);

app.post('/api/location/reverse-geocode', async (req, res) => {
  const lat = Number(req.body?.lat);
  const lon = Number(req.body?.lon);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ error: 'lat and lon are required numbers' });
  }

  try {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', String(lat));
    url.searchParams.set('lon', String(lon));

    const response = await fetch(url.toString(), {
      headers: {
        'User-Agent': 'HandAll/1.0 (student planner)',
        Accept: 'application/json',
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Reverse geocoding failed (${response.status})`);
    }

    const address = data?.address || {};
    const city =
      address.city ||
      address.town ||
      address.village ||
      address.municipality ||
      address.county ||
      '';
    const state = address.state || address.region || '';
    const country = address.country || '';
    const parts = [city, state, country].filter(Boolean);

    res.json({
      success: true,
      location: parts.join(', '),
      displayName: data?.display_name || parts.join(', '),
    });
  } catch (error) {
    console.error('Reverse geocode error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to resolve location',
    });
  }
});

app.post('/api/goals/nearby-events', async (req, res) => {
  const location = typeof req.body?.location === 'string' ? req.body.location.trim() : '';
  const country = typeof req.body?.country === 'string' ? req.body.country.trim() || 'US' : 'US';

  if (!location) {
    return res.status(400).json({ error: 'location is required' });
  }

  try {
    const db = await getDB();
    const user = await db.get('SELECT * FROM users WHERE id = ?', req.localUser.id);
    
    // If request body provides sideGoals, use those (temporary override)
    // otherwise use the user's saved profile goals.
    const sideGoals = Array.isArray(req.body?.sideGoals) 
      ? req.body.sideGoals 
      : sideGoalsListFromUserRow(user);
      
    const cappedGoals = sideGoals.slice(0, 5);
    const funLimit = Math.min(10, GOALS_FIRECRAWL_MAX_RESULTS_PER_USE);
    const remainingBudget = Math.max(0, GOALS_FIRECRAWL_MAX_RESULTS_PER_USE - funLimit);
    const perGoalLimit = cappedGoals.length > 0
      ? Math.max(1, Math.floor(remainingBudget / cappedGoals.length))
      : 0;

    const funQuery = `fun events, festivals, live music, student activities, things to do near ${location} this week`;
    const funRawResults = await searchFirecrawlEvents({
      query: funQuery,
      location,
      country,
      limit: funLimit,
    });

    const goalEventGroups = [];
    for (const goal of cappedGoals) {
      const goalQuery = `events, meetups, classes, workshops, competitions, communities near ${location} for ${goal}`;
      const goalRawResults = await searchFirecrawlEvents({
        query: goalQuery,
        location,
        country,
        limit: perGoalLimit,
      });
      goalEventGroups.push({
        goal,
        query: goalQuery,
        results: dedupeFirecrawlResults(
          goalRawResults.map((item) => normalizeFirecrawlSearchResult(item, 'goal', goal)),
        ),
      });
    }

    const funEvents = dedupeFirecrawlResults(
      funRawResults.map((item) => normalizeFirecrawlSearchResult(item, 'fun')),
    );

    const payload = {
      location,
      country,
      goals: sideGoals,
      cappedGoals,
      resultBudget: GOALS_FIRECRAWL_MAX_RESULTS_PER_USE,
      funQuery,
      funEvents,
      goalEventGroups,
      searchedAt: new Date().toISOString(),
    };

    const persisted = await persistGoalEventSearchSnapshot({
      db,
      userId: req.localUser.id,
      location,
      country,
      goals: sideGoals,
      payload,
    });

    res.json({
      success: true,
      searchId: persisted.searchId,
      filePath: persisted.filePath,
      location,
      country,
      goals: sideGoals,
      cappedGoals,
      resultBudget: GOALS_FIRECRAWL_MAX_RESULTS_PER_USE,
      funQuery,
      funEvents,
      goalEventGroups,
    });
  } catch (error) {
    console.error('Nearby goals/events search error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to search nearby events',
    });
  }
});

app.get('/api/proxy/ical', async (req, res) => {
  const { url } = req.query;
  if (typeof url !== 'string' || !url.trim()) {
    return res.status(400).json({ error: 'url parameter is required' });
  }

  try {
    const fetchOptions = {};
    if (typeof AbortController === 'function') {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s timeout
        fetchOptions.signal = controller.signal;
        res.on('finish', () => clearTimeout(timeoutId));
    }

    const response = await fetch(url, fetchOptions);

    if (!response.ok) {
      console.warn(`Failed to fetch calendar from ${url}: ${response.status} ${response.statusText}`);
      return res.status(response.status).json({ 
        error: `The calendar source returned an error: ${response.status} ${response.statusText}`,
        details: 'Ensure your private iCal link is correctly copied and accessible.'
      });
    }

    const data = await response.text();
    if (!data || !data.includes('BEGIN:VCALENDAR')) {
      return res.status(422).json({ 
        error: 'The source did not return a valid iCal file.',
        details: 'Check that the URL is a direct link to an .ics file.'
      });
    }

    res.type('text/calendar').send(data);
  } catch (error) {
    console.error('iCal proxy error:', error);
    const isTimeout = error instanceof Error && error.name === 'AbortError';
    res.status(500).json({ 
      error: isTimeout ? 'Request timed out' : 'Failed to proxy iCal request',
      details: error instanceof Error ? error.message : String(error)
    });
  }
});

app.get('/api/google-calendar/events', async (req, res) => {
  const start = typeof req.query.start === 'string' ? req.query.start : null;
  const end = typeof req.query.end === 'string' ? req.query.end : null;
  const calendarId = typeof req.query.calendarId === 'string' ? req.query.calendarId : undefined;
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const maxResults = typeof req.query.maxResults === 'string' ? Number.parseInt(req.query.maxResults, 10) : undefined;

  if (!start || !end) {
    return res.status(400).json({ error: 'Missing required start or end query parameter' });
  }

  const startDate = new Date(start);
  const endDate = new Date(end);

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return res.status(400).json({ error: 'Invalid start or end date' });
  }

  if (endDate <= startDate) {
    return res.status(400).json({ error: 'The end date must be after the start date' });
  }

  try {
    const result = await fetchGoogleCalendarEvents({
      calendarId,
      timeMin: startDate.toISOString(),
      timeMax: endDate.toISOString(),
      maxResults: Number.isFinite(maxResults) ? Math.min(maxResults, 1000) : 250,
      q,
    });

    res.json({
      success: true,
      ...result,
      range: {
        start: startDate.toISOString(),
        end: endDate.toISOString(),
      },
    });
  } catch (error) {
    console.error('Google Calendar import error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to fetch Google Calendar events',
    });
  }
});

app.post('/api/google-calendar/oauth-events', async (req, res) => {
  const {
    providerToken,
    start,
    end,
    calendarId,
    q,
    maxResults,
  } = req.body || {};

  if (typeof providerToken !== 'string' || !providerToken.trim()) {
    return res.status(400).json({ error: 'providerToken is required' });
  }

  if (typeof start !== 'string' || typeof end !== 'string') {
    return res.status(400).json({ error: 'start and end are required' });
  }

  const startDate = new Date(start);
  const endDate = new Date(end);

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return res.status(400).json({ error: 'Invalid start or end date' });
  }

  if (endDate <= startDate) {
    return res.status(400).json({ error: 'The end date must be after the start date' });
  }

  try {
    const result = await fetchGoogleCalendarEventsWithAccessToken({
      accessToken: providerToken.trim(),
      calendarId: typeof calendarId === 'string' ? calendarId : undefined,
      timeMin: startDate.toISOString(),
      timeMax: endDate.toISOString(),
      maxResults: Number.isFinite(Number(maxResults)) ? Math.min(Number(maxResults), 1000) : 250,
      q: typeof q === 'string' ? q : undefined,
    });

    res.json({
      success: true,
      ...result,
      range: {
        start: startDate.toISOString(),
        end: endDate.toISOString(),
      },
    });
  } catch (error) {
    console.error('Google OAuth calendar import error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to fetch Google Calendar events with Google login',
    });
  }
});

app.get('/api/google-calendar/connection', async (req, res) => {
  const db = await getDB();
  const user = await db.get(
    `SELECT google_calendar_connected, google_calendar_calendar_id
     FROM users
     WHERE id = ?`,
    req.localUser.id,
  );

  res.json({
    success: true,
    connected: !!user?.google_calendar_connected,
    calendarId: user?.google_calendar_calendar_id || 'primary',
  });
});

app.post('/api/google-calendar/connect', async (req, res) => {
  const {
    providerToken,
    providerRefreshToken,
    providerTokenExpiry,
    calendarId,
    start,
    end,
    q,
    maxResults,
  } = req.body || {};

  if (typeof providerToken !== 'string' || !providerToken.trim()) {
    return res.status(400).json({ error: 'providerToken is required' });
  }

  let syncRange;
  try {
    syncRange = buildCalendarSyncRange(start, end);
  } catch (error) {
    return res.status(400).json({
      error: error instanceof Error ? error.message : 'Invalid calendar sync range',
    });
  }

  try {
    const result = await fetchGoogleCalendarEventsWithAccessToken({
      accessToken: providerToken.trim(),
      calendarId: typeof calendarId === 'string' ? calendarId : undefined,
      timeMin: syncRange.start,
      timeMax: syncRange.end,
      maxResults: Number.isFinite(Number(maxResults)) ? Math.min(Number(maxResults), 1000) : 250,
      q: typeof q === 'string' ? q : undefined,
    });

    const db = await getDB();
    await db.run(
      `UPDATE users
       SET google_calendar_connected = 1,
           google_calendar_calendar_id = ?,
           google_calendar_access_token = ?,
           google_calendar_refresh_token = CASE
             WHEN ? IS NULL OR ? = '' THEN google_calendar_refresh_token
             ELSE ?
           END,
           google_calendar_token_expiry = CASE
             WHEN ? IS NULL OR ? = '' THEN google_calendar_token_expiry
             ELSE ?
           END
       WHERE id = ?`,
      result.calendarId || 'primary',
      providerToken.trim(),
      providerRefreshToken ?? null,
      providerRefreshToken ?? null,
      providerRefreshToken ?? null,
      providerTokenExpiry ?? null,
      providerTokenExpiry ?? null,
      providerTokenExpiry ?? null,
      req.localUser.id,
    );

    const sourceUrl = `google-oauth:${result.calendarId || 'primary'}`;
    await db.run(
      'INSERT INTO calendar_sources (user_id, url) VALUES (?, ?) ON CONFLICT DO NOTHING',
      req.localUser.id,
      sourceUrl,
    );
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', sourceUrl, req.localUser.id);
    console.log(
      '[handall:calendar] google connect set active_source=%s user=%s',
      sourceUrl,
      req.localUser.id,
    );

    res.json({
      success: true,
      connected: true,
      sourceUrl,
      ...result,
      range: syncRange,
    });
  } catch (error) {
    console.error('Google Calendar connect error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to connect Google Calendar',
    });
  }
});

app.post('/api/google-calendar/sync-connected', async (req, res) => {
  const { start, end, q, maxResults } = req.body || {};

  let syncRange;
  try {
    syncRange = buildCalendarSyncRange(start, end);
  } catch (error) {
    return res.status(400).json({
      error: error instanceof Error ? error.message : 'Invalid calendar sync range',
    });
  }

  try {
    const db = await getDB();
    const user = await db.get(
      `SELECT google_calendar_connected, google_calendar_calendar_id, google_calendar_refresh_token
       FROM users
       WHERE id = ?`,
      req.localUser.id,
    );

    if (!user?.google_calendar_connected) {
      return res.status(400).json({ error: 'Google Calendar is not connected for this user.' });
    }

    if (!user.google_calendar_refresh_token) {
      return res.status(400).json({
        error: 'No Google refresh token is stored. Reconnect Google Calendar and approve access again.',
      });
    }

    const result = await fetchGoogleCalendarEventsWithRefreshToken({
      refreshToken: user.google_calendar_refresh_token,
      calendarId: user.google_calendar_calendar_id || 'primary',
      timeMin: syncRange.start,
      timeMax: syncRange.end,
      maxResults: Number.isFinite(Number(maxResults)) ? Math.min(Number(maxResults), 1000) : 250,
      q: typeof q === 'string' ? q : undefined,
    });

    await db.run(
      `UPDATE users
       SET google_calendar_access_token = ?,
           google_calendar_token_expiry = ?
       WHERE id = ?`,
      result.refreshedAccessToken,
      result.refreshedAccessTokenExpiry || '',
      req.localUser.id,
    );

    res.json({
      success: true,
      connected: true,
      sourceUrl: `google-oauth:${result.calendarId || 'primary'}`,
      calendarId: result.calendarId,
      events: result.events,
      tasks: result.tasks,
      range: syncRange,
    });
  } catch (error) {
    console.error('Google Calendar sync-connected error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to sync connected Google Calendar',
    });
  }
});

app.delete('/api/google-calendar/connection', async (req, res) => {
  const db = await getDB();
  const user = await db.get(
    'SELECT google_calendar_calendar_id FROM users WHERE id = ?',
    req.localUser.id,
  );
  const sourceUrl = `google-oauth:${user?.google_calendar_calendar_id || 'primary'}`;

  await db.run(
    `UPDATE users
     SET google_calendar_connected = 0,
         google_calendar_calendar_id = '',
         google_calendar_access_token = '',
         google_calendar_refresh_token = '',
         google_calendar_token_expiry = ''
     WHERE id = ?`,
    req.localUser.id,
  );
  await db.run(
    'DELETE FROM calendar_sources WHERE user_id = ? AND url = ?',
    req.localUser.id,
    sourceUrl,
  );

  await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', '', req.localUser.id);
  const after = await resolveActiveCalendarSource(db, req.localUser.id);
  if (after.activeUrl) {
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', after.activeUrl, req.localUser.id);
  }
  console.log(
    '[handall:calendar] google disconnect user=%s new_active=%s',
    req.localUser.id,
    after.activeUrl || '(none)',
  );

  res.json({ success: true, sourceUrl, active_calendar_source_url: after.activeUrl || '' });
});

app.post('/api/calendar-url-preview', async (req, res) => {
  const { url } = req.body || {};

  if (typeof url !== 'string' || !url.trim()) {
    return res.status(400).json({ error: 'url is required' });
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url.trim());
  } catch {
    return res.status(400).json({ error: 'Invalid calendar URL' });
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return res.status(400).json({ error: 'Only http and https calendar URLs are supported' });
  }

  try {
    const response = await fetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'HandAll-Calendar-Importer/1.0',
      },
    });

    if (!response.ok) {
      return res.status(response.status).json({
        error: `Failed to fetch calendar URL (${response.status} ${response.statusText})`,
      });
    }

    const icalData = await response.text();
    res.json({
      success: true,
      url: parsedUrl.toString(),
      icalData,
    });
  } catch (error) {
    console.error('Calendar URL preview fetch error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to fetch calendar URL',
    });
  }
});

app.post('/api/calendar-imports', async (req, res) => {
  const { sourceUrl, importType, events, tasks } = req.body;

  if (typeof sourceUrl !== 'string' || !sourceUrl.trim()) {
    return res.status(400).json({ error: 'sourceUrl is required' });
  }

  if (!Array.isArray(events) || !Array.isArray(tasks)) {
    return res.status(400).json({ error: 'events and tasks arrays are required' });
  }

  try {
    const db = await getDB();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeSource = sourceUrl
      .replace(/^file:\/\//, '')
      .replace(/[^a-zA-Z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'calendar-import';
    const fileName = `${timestamp}-${safeSource}.json`;
    const relativePath = path.join('backend', 'imports', 'generated', fileName);
    const absolutePath = path.join(calendarImportsDir, fileName);

    const payload = {
      sourceUrl,
      importType: typeof importType === 'string' ? importType : 'ical',
      importedAt: new Date().toISOString(),
      eventCount: events.length,
      events,
      tasks,
    };

    fs.writeFileSync(absolutePath, JSON.stringify(payload, null, 2), 'utf8');

    const result = await db.run(
      `INSERT INTO calendar_imports (user_id, source_url, import_type, event_count, file_path, payload_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      req.localUser.id,
      sourceUrl,
      payload.importType,
      events.length,
      relativePath,
      JSON.stringify(payload)
    );

    const trimmed = sourceUrl.trim();
    await db.run('INSERT INTO calendar_sources (user_id, url) VALUES (?, ?) ON CONFLICT DO NOTHING', req.localUser.id, trimmed);
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', trimmed, req.localUser.id);
    console.log(
      '[handall:calendar] POST /api/calendar-imports user=%s active_set=%s events_in_payload=%s',
      req.localUser.id,
      trimmed,
      events.length
    );

    res.json({
      success: true,
      importId: result.lastID,
      filePath: relativePath,
      active_calendar_source_url: trimmed,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const errStack = error instanceof Error ? error.stack : undefined;
    console.error('[handall:calendar] POST /api/calendar-imports failed:', errMsg);
    if (errStack) {
      console.error(errStack);
    }
    res.status(500).json({
      error: 'Failed to persist calendar import',
      details: errMsg,
      code: 'CALENDAR_IMPORT_PERSIST',
    });
  }
});

// --- User Profile Endpoints ---
app.get('/api/user', async (req, res) => {
  const user = await getUserWithCalendarSources(req.localUser.id);
  res.json(user || req.localUser);
});

app.post('/api/user/setup', async (req, res) => {
  const {
    username,
    wake_time,
    sleep_time,
    side_goal,
    side_goals,
    motivation,
    google_calendar_url,
    calendar_urls,
    active_calendar_source_url,
  } = req.body;
  const db = await getDB();
  const uid = req.localUser.id;
  const current = await db.get('SELECT * FROM users WHERE id = ?', uid);
  if (!current) {
    return res.status(404).json({ error: 'User not found' });
  }

  let nextUsername = current.username || 'Student';
  if (typeof username === 'string' && username.trim()) nextUsername = username.trim();

  let nextWake = current.wake_time || '07:00';
  if (typeof wake_time === 'string' && wake_time.trim()) nextWake = wake_time.trim();

  let nextSleep = current.sleep_time || '23:00';
  if (typeof sleep_time === 'string' && sleep_time.trim()) nextSleep = sleep_time.trim();

  let sideGoalsJson = current.side_goals_json || '[]';
  let legacySideGoal = current.side_goal || '';
  if (Array.isArray(side_goals)) {
    const cleaned = side_goals.map((s) => String(s).trim()).filter(Boolean);
    sideGoalsJson = JSON.stringify(cleaned);
    legacySideGoal = cleaned[0] || '';
  } else if (typeof side_goal === 'string') {
    const t = side_goal.trim();
    if (t) {
      sideGoalsJson = JSON.stringify([t]);
      legacySideGoal = t;
    }
  }

  let nextMotivation = Number.isFinite(Number(current.motivation)) ? Number(current.motivation) : 50;
  if (motivation !== undefined && motivation !== null && String(motivation).length > 0) {
    const n = Number(motivation);
    if (Number.isFinite(n)) nextMotivation = Math.max(0, Math.min(100, Math.round(n)));
  }

  const calendarUrls = Array.isArray(calendar_urls)
    ? [...new Set(calendar_urls.filter((url) => typeof url === 'string' && url.trim()).map((url) => url.trim()))]
    : null;
  let nextGcal = current.google_calendar_url || '';
  if (calendarUrls) {
    nextGcal = calendarUrls[0] ?? '';
  } else if (typeof google_calendar_url === 'string') {
    nextGcal = google_calendar_url;
  }

  await db.run(
    `UPDATE users
     SET username = ?, wake_time = ?, sleep_time = ?, side_goal = ?, side_goals_json = ?, motivation = ?, google_calendar_url = ?, setup_completed = 1
     WHERE id = ?`,
    nextUsername,
    nextWake,
    nextSleep,
    legacySideGoal,
    sideGoalsJson,
    nextMotivation,
    nextGcal,
    uid
  );

  if (calendarUrls) {
    await db.run('DELETE FROM calendar_sources WHERE user_id = ?', uid);
    for (const url of calendarUrls) {
      await db.run('INSERT INTO calendar_sources (user_id, url) VALUES (?, ?) ON CONFLICT DO NOTHING', uid, url);
    }
    if (calendarUrls.length === 0) {
      await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', '', uid);
      console.log('[handall:calendar] user/setup cleared active_calendar (no calendar_urls) user=%s', uid);
    }
  }

  let nextActive =
    typeof active_calendar_source_url === 'string' ? active_calendar_source_url.trim() : '';
  if (nextActive) {
    const sources = await db.all('SELECT url FROM calendar_sources WHERE user_id = ?', uid);
    const ok = sources.some((s) => s.url === nextActive);
    const userRow = await db.get('SELECT * FROM users WHERE id = ?', uid);
    const gOk =
      nextActive.startsWith('google-oauth:') &&
      userRow?.google_calendar_connected &&
      nextActive === googleOAuthSourceUrl(userRow);
    if (!ok && !gOk) {
      return res.status(400).json({
        error: 'active_calendar_source_url must match a row in calendar_sources or your connected Google calendar.',
      });
    }
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', nextActive, uid);
  } else if (calendarUrls && calendarUrls.length > 0) {
    const pick = calendarUrls[calendarUrls.length - 1];
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', pick, uid);
  }

  const user = await getUserWithCalendarSources(uid);
  res.json({ success: true, user });
});

app.patch('/api/user/active-calendar', async (req, res) => {
  try {
    const raw = req.body?.active_calendar_source_url;
    if (typeof raw !== 'string' || !raw.trim()) {
      return res.status(400).json({ error: 'active_calendar_source_url is required' });
    }
    const nextActive = raw.trim();
    const db = await getDB();
    const uid = req.localUser.id;
    const userRow = await db.get('SELECT * FROM users WHERE id = ?', uid);
    const sources = await db.all('SELECT url FROM calendar_sources WHERE user_id = ?', uid);
    const ok = sources.some((s) => s.url === nextActive);
    const gOk =
      nextActive.startsWith('google-oauth:') &&
      userRow?.google_calendar_connected &&
      nextActive === googleOAuthSourceUrl(userRow);
    if (!ok && !gOk) {
      return res.status(400).json({
        error: 'Unknown calendar source. Import the calendar or connect Google first.',
      });
    }
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', nextActive, uid);
    console.log('[handall:calendar] PATCH active-calendar user=%s url=%s', uid, nextActive);
    const user = await getUserWithCalendarSources(uid);
    res.json({ success: true, user });
  } catch (err) {
    console.error('active-calendar patch:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update active calendar' });
  }
});

app.patch('/api/user/motivation', async (req, res) => {
  try {
    const n = Number(req.body?.motivation);
    if (!Number.isFinite(n)) {
      return res.status(400).json({ error: 'motivation must be a number' });
    }
    const m = Math.max(0, Math.min(100, Math.round(n)));
    const db = await getDB();
    await db.run('UPDATE users SET motivation = ? WHERE id = ?', m, req.localUser.id);
    const user = await getUserWithCalendarSources(req.localUser.id);
    res.json({ success: true, user });
  } catch (err) {
    console.error('motivation patch:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update motivation' });
  }
});

function normalizePlannerTaskType(t) {
  const x = String(t || 'working').toLowerCase();
  if (x === 'free') return 'freetime';
  return x;
}

app.post('/api/schedule/rebalance', async (req, res) => {
  try {
    const db = await getDB();
    const uid = req.localUser.id;
    const result = await runScheduleRebalanceCore(db, uid, {
      motivation: req.body?.motivation,
      horizon_days: req.body?.horizon_days,
      timezone: req.body?.timezone,
    });
    if (!result.ok) {
      if (result.status === 404) {
        return res.status(404).json({ error: result.error });
      }
      return res.status(result.status || 503).json({
        error: result.error,
        detail: result.detail,
        user: result.user,
      });
    }
    res.json(result.data);
  } catch (err) {
    console.error('schedule rebalance:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Rebalance failed' });
  }
});

app.post('/api/schedule/clear-generated', async (req, res) => {
  try {
    const db = await getDB();
    const result = await clearGeneratedScheduleCore(db, req.localUser.id);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('clear-generated schedule:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to clear generated schedule',
    });
  }
});

// --- Task Management Endpoints ---
app.get('/api/tasks', async (req, res) => {
  const db = await getDB();
  const uid = req.localUser.id;
  const resolved = await resolveActiveCalendarSource(db, uid);
  const activeUrl = resolved.activeUrl;
  console.log(
    '[handall:calendar] GET /api/tasks user=%s resolution=%s active_source=%s',
    uid,
    resolved.source,
    activeUrl || '(none)',
  );
  const all = await db.all(
    'SELECT * FROM tasks WHERE user_id = ? ORDER BY start_time ASC',
    uid
  );
  const tasks = activeUrl
    ? all.filter((t) => taskMatchesActiveCalendar(t, activeUrl))
    : [];
  if (!activeUrl) {
    console.log('[handall:calendar] GET /api/tasks returning 0 rows (no active source)');
  } else {
    console.log(
      '[handall:calendar] GET /api/tasks filtered %s/%s',
      tasks.length,
      all.length,
    );
  }
  res.json(tasks.map((t) => taskRowToApiPayload(t)));
});

app.post('/api/tasks/bulk', async (req, res) => {
  const { events } = req.body;
  const timezone =
    typeof req.body?.timezone === 'string' && req.body.timezone.trim()
      ? req.body.timezone.trim()
      : 'UTC';

  if (!Array.isArray(events)) {
    return res.status(400).json({ error: 'events array is required' });
  }

  const db = await getDB();
  const uid = req.localUser.id;
  console.log(`Bulk upserting ${events.length} events for user ${uid}`);

  try {
    await db.withTransaction(async (tx) => {
      for (const event of events) {
        const existing = await tx.get(
          'SELECT id FROM tasks WHERE user_id = ? AND (external_id = ? OR (external_id IS NULL AND title = ? AND start_time = ?))',
          uid,
          event.id,
          event.title,
          event.start,
        );

        if (existing) {
          await tx.run(
            'UPDATE tasks SET title = ?, description = ?, start_time = ?, end_time = ?, type = ?, status = ?, external_id = ?, source_url = ? WHERE id = ?',
            event.title,
            event.description || null,
            event.start,
            event.end,
            event.type,
            event.completed ? 'Completed' : 'Accepted',
            event.id,
            event.source_url || null,
            existing.id,
          );
        } else {
          await tx.run(
            'INSERT INTO tasks (user_id, external_id, title, description, start_time, end_time, type, source_url, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            uid,
            event.id,
            event.title,
            event.description || null,
            event.start,
            event.end,
            event.type,
            event.source_url || null,
            event.completed ? 'Completed' : 'Accepted',
          );
        }
      }
    });

    const resolvedAfterBulk = await resolveActiveCalendarSource(db, uid);
    const allTasks = await db.all('SELECT * FROM tasks WHERE user_id = ?', uid);
    const visibleForActive = resolvedAfterBulk.activeUrl
      ? allTasks.filter((t) => taskMatchesActiveCalendar(t, resolvedAfterBulk.activeUrl))
      : [];
    console.log(
      '[handall:calendar] POST /api/tasks/bulk user=%s resolution=%s active=%s bulk_rows=%s tasks_in_db=%s tasks_matching_active=%s',
      uid,
      resolvedAfterBulk.source,
      resolvedAfterBulk.activeUrl || '(none)',
      events.length,
      allTasks.length,
      visibleForActive.length
    );

    const user = await db.get('SELECT * FROM users WHERE id = ?', uid);
    const motivation = Number.isFinite(Number(user?.motivation))
      ? Math.max(0, Math.min(100, Math.round(Number(user.motivation))))
      : 50;

    const pipeline = await runUnifiedCalendarPipeline(db, uid, events, timezone, motivation);

    res.json({
      success: true,
      breakdown: pipeline.breakdown,
      classification: pipeline.classification,
      goals: pipeline.goals,
      rebalance: pipeline.rebalance,
    });
  } catch (err) {
    console.error('Bulk upsert error:', err);
    res.status(500).json({ error: 'Failed to bulk sync', details: err.message });
  }
});

app.post('/api/tasks', async (req, res) => {
  try {
    const rawId = req.localUser?.id;
    const localUserId =
      rawId == null ? NaN : typeof rawId === 'bigint' ? Number(rawId) : Number(rawId);
    if (!Number.isFinite(localUserId)) {
      return res.status(500).json({ error: 'User session not bound to a local profile' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const title = body.title != null ? String(body.title).trim() : '';
    const description =
      body.description != null && String(body.description).trim() !== ''
        ? String(body.description).trim()
        : null;
    const start = body.start != null ? String(body.start) : '';
    const end = body.end != null ? String(body.end) : '';
    const type = body.type != null ? String(body.type) : 'assignment';

    if (!title || !start || !end) {
      return res.status(400).json({ error: 'title, start, and end are required' });
    }

    const db = await getDB();
    const externalId = randomUUID();
    console.log('Adding task:', title, 'for user:', localUserId);
    const result = await db.run(
      'INSERT INTO tasks (user_id, external_id, title, description, start_time, end_time, type, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      localUserId,
      externalId,
      title,
      description,
      start,
      end,
      type,
      'Accepted'
    );
    const newId = result?.lastID ?? result?.lastInsertRowid;
    console.log('Task added with ID:', newId, 'external_id:', externalId);
    res.json({ success: true, id: newId, external_id: externalId });
  } catch (err) {
    console.error('Add task error:', err);
    const message = err instanceof Error ? err.message : 'Failed to add task';
    res.status(500).json({ error: message });
  }
});

app.patch('/api/tasks/:id', async (req, res) => {
    const { id } = req.params;
    const { title, description, start, end, type, completed, status } = req.body;
    const db = await getDB();
    
    const task = await db.get('SELECT * FROM tasks WHERE user_id = ? AND (id = ? OR external_id = ?)', req.localUser.id, id, id);
    
    if (!task) {
        return res.status(404).json({ error: 'Task not found' });
    }

    // Prepare fields for update
    const nextTitle = title !== undefined ? title : task.title;
    const nextDesc = description !== undefined ? description : task.description;
    const nextStart = start !== undefined ? start : task.start_time;
    const nextEnd = end !== undefined ? end : task.end_time;
    const nextType = type !== undefined ? type : task.type;
    
    let nextStatus = task.status;
    if (completed !== undefined) {
        nextStatus = completed ? 'Completed' : 'Accepted';
    } else if (status !== undefined) {
        nextStatus = status;
    }

    try {
        await db.run(
            'UPDATE tasks SET title = ?, description = ?, start_time = ?, end_time = ?, type = ?, status = ? WHERE id = ?',
            nextTitle, nextDesc, nextStart, nextEnd, nextType, nextStatus, task.id
        );

        if (completed === true && task.status !== 'Completed') {
            let xpGained = 10;
            const tlower = String(nextType || '').toLowerCase();
            if (tlower === 'working') xpGained = 50;
            else if (tlower === 'goal') xpGained = 30;

            const user = await db.get('SELECT * FROM users WHERE id = ?', req.localUser.id);
            const newXp = (user.xp || 0) + xpGained;
            const newLevel = Math.floor(newXp / 100);

            await db.run('UPDATE users SET xp = ?, level = ? WHERE id = ?', newXp, newLevel, req.localUser.id);
            return res.json({ success: true, xpGained, newLevel, newXp });
        }

        res.json({ success: true });
    } catch (err) {
        console.error('Update task error:', err);
        res.status(500).json({ error: 'Failed to update task' });
    }
});

app.delete('/api/tasks/source', async (req, res) => {
  const sourceUrl = typeof req.query.url === 'string' ? req.query.url : null;

  if (!sourceUrl) {
    return res.status(400).json({ error: 'Missing source url' });
  }

  const db = await getDB();
  const sourcedTasks = await db.all(
    `SELECT id, external_id, type, title, start_time
     FROM tasks
     WHERE user_id = ?
       AND (source_url = ? OR planner_source_url = ?)`,
    req.localUser.id,
    sourceUrl,
    sourceUrl
  );

  const matchedTasks = [...sourcedTasks];
  const seenTaskIds = new Set(sourcedTasks.map((task) => Number(task.id)));

  if (matchedTasks.length === 0) {
    const importRows = await db.all(
      `SELECT payload_json
       FROM calendar_imports
       WHERE user_id = ? AND source_url = ?
       ORDER BY created_at DESC, id DESC`,
      req.localUser.id,
      sourceUrl
    );

    for (const row of importRows) {
      let payload;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        continue;
      }

      const importedEvents = Array.isArray(payload?.events) ? payload.events : [];
      for (const event of importedEvents) {
        const externalId = event?.id != null ? String(event.id) : '';
        const title = event?.title != null ? String(event.title) : '';
        const start = event?.start != null ? String(event.start) : '';
        if (!externalId && (!title || !start)) {
          continue;
        }

        const task = await db.get(
          `SELECT id, external_id, type, title, start_time
           FROM tasks
           WHERE user_id = ?
             AND (
               external_id = ?
               OR (title = ? AND start_time = ?)
             )
           ORDER BY id DESC
           LIMIT 1`,
          req.localUser.id,
          externalId,
          title,
          start
        );

        if (task && !seenTaskIds.has(Number(task.id))) {
          seenTaskIds.add(Number(task.id));
          matchedTasks.push(task);
        }
      }
    }
  }

  const sourcedTaskIds = matchedTasks.map((task) => Number(task.id)).filter(Number.isFinite);
  const assignmentKeys = sourcedTasks
    .filter((task) => String(task.type || '').toLowerCase() === 'assignment')
    .map((task) =>
      task?.external_id && String(task.external_id).trim()
        ? String(task.external_id).trim()
        : `handall-db-${task.id}`
    );
  const fallbackAssignmentKeys = matchedTasks
    .filter((task) => String(task.type || '').toLowerCase() === 'assignment')
    .map((task) =>
      task?.external_id && String(task.external_id).trim()
        ? String(task.external_id).trim()
        : `handall-db-${task.id}`
    );
  const allAssignmentKeys = [...new Set([...assignmentKeys, ...fallbackAssignmentKeys])];

  if (allAssignmentKeys.length > 0) {
    const placeholders = allAssignmentKeys.map(() => '?').join(', ');
    await db.run(
      `DELETE FROM ai_planning_items
       WHERE user_id = ?
         AND assignment_external_id IN (${placeholders})`,
      req.localUser.id,
      ...allAssignmentKeys
    );

    const derivedTaskConditions = allAssignmentKeys
      .map(() => '(external_id = ? OR external_id LIKE ? OR external_id LIKE ?)')
      .join(' OR ');
    await db.run(
      `DELETE FROM tasks
       WHERE user_id = ?
         AND lower(type) = 'working'
         AND (${derivedTaskConditions})`,
      req.localUser.id,
      ...allAssignmentKeys.flatMap((key) => [key, `${key}-working-%`, `${key}-sub-%`])
    );
  }

  if (sourcedTaskIds.length > 0) {
    const idPlaceholders = sourcedTaskIds.map(() => '?').join(', ');
    await db.run(
      `DELETE FROM tasks
       WHERE user_id = ?
         AND id IN (${idPlaceholders})`,
      req.localUser.id,
      ...sourcedTaskIds
    );
  }

  await db.run(
    'DELETE FROM tasks WHERE user_id = ? AND (source_url = ? OR planner_source_url = ?)',
    req.localUser.id,
    sourceUrl,
    sourceUrl
  );
  await db.run(
    'DELETE FROM calendar_imports WHERE user_id = ? AND source_url = ?',
    req.localUser.id,
    sourceUrl
  );
  await db.run('DELETE FROM calendar_sources WHERE user_id = ? AND url = ?', req.localUser.id, sourceUrl);
  const afterDelete = await resolveActiveCalendarSource(db, req.localUser.id);
  if (afterDelete.activeUrl) {
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', afterDelete.activeUrl, req.localUser.id);
  } else {
    await db.run('UPDATE users SET active_calendar_source_url = ? WHERE id = ?', '', req.localUser.id);
  }
  console.log(
    '[handall:calendar] DELETE /api/tasks/source user=%s removed=%s new_active=%s',
    req.localUser.id,
    sourceUrl,
    afterDelete.activeUrl || '(none)',
  );
  const remainingSources = await db.get(
    'SELECT COUNT(*) AS count FROM calendar_sources WHERE user_id = ?',
    req.localUser.id
  );
  const user = await db.get('SELECT * FROM users WHERE id = ?', req.localUser.id);
  let clearedGenerated = null;
  if (Number(remainingSources?.count || 0) === 0 && sideGoalsListFromUserRow(user).length === 0) {
    clearedGenerated = await clearGeneratedScheduleCore(db, req.localUser.id);
  }

  res.json({
    success: true,
    deletedTaskCount: sourcedTaskIds.length,
    clearedGenerated,
  });
});

app.delete('/api/tasks/:id', async (req, res) => {
    const { id } = req.params;
    const db = await getDB();
    const task = await db.get(
      'SELECT * FROM tasks WHERE user_id = ? AND (id = ? OR external_id = ?)',
      req.localUser.id,
      id,
      id,
    );
    if (task) {
      const key = assignmentExternalKeyForRow(task);
      await db.run(
        'DELETE FROM ai_planning_items WHERE user_id = ? AND assignment_external_id = ?',
        req.localUser.id,
        key,
      );
    }
    await db.run('DELETE FROM tasks WHERE user_id = ? AND (id = ? OR external_id = ?)', req.localUser.id, id, id);
    res.json({ success: true });
});

app.delete('/api/tasks', async (req, res) => {
  try {
    const db = await getDB();
    const tasksResult = await db.run(
      'DELETE FROM tasks WHERE user_id = ?',
      req.localUser.id,
    );
    const planningResult = await db.run(
      'DELETE FROM ai_planning_items WHERE user_id = ?',
      req.localUser.id,
    );

    res.json({
      success: true,
      deletedTasks: Number(tasksResult?.changes || 0),
      deletedPlanningItems: Number(planningResult?.changes || 0),
    });
  } catch (err) {
    console.error('delete all tasks:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to remove all events',
    });
  }
});

app.get('/api/planning-items', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(
      `SELECT id, item_type, assignment_external_id, assignment_title, side_goal, title, description,
              estimated_minutes, sort_order, due_iso, rationale
       FROM ai_planning_items WHERE user_id = ? ORDER BY item_type, assignment_external_id, sort_order, id`,
      req.localUser.id,
    );
    res.json({ success: true, items: rows });
  } catch (e) {
    console.error('planning-items:', e);
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to load planning items' });
  }
});

app.post('/api/ai/assignment-breakdown', async (req, res) => {
  try {
    const taskId = req.body?.taskId != null ? String(req.body.taskId) : '';
    if (!taskId) {
      return res.status(400).json({ error: 'taskId is required' });
    }
    const db = await getDB();
    const uid = req.localUser.id;
    const task = await db.get(
      'SELECT * FROM tasks WHERE user_id = ? AND (id = ? OR external_id = ?)',
      uid,
      taskId,
      taskId,
    );
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    const ttype = String(task.type || '').toLowerCase();
    if (ttype !== 'assignment') {
      return res.status(400).json({ error: 'Only assignment tasks can be broken down into subtasks' });
    }
    const user = await db.get('SELECT * FROM users WHERE id = ?', uid);
    const motivation = Number.isFinite(Number(user?.motivation))
      ? Math.max(0, Math.min(100, Math.round(Number(user.motivation))))
      : 50;
    let plannerRes;
    try {
      plannerRes = await postPlanner('/ai/assignment-subtasks', {
        parent_title: task.title,
        parent_description: task.description || '',
        due_date_iso: task.start_time,
        motivation,
      });
    } catch (netErr) {
      console.error('Planner unreachable (assignment subtasks):', netErr);
      return res.status(503).json({
        error: 'Planner service unreachable. Start the Python backend on port 8011.',
        subtasks: [],
      });
    }
    const { ok, data } = plannerRes;
    if (!ok || !data || data.success === false) {
      return res.status(503).json({
        error:
          (data && data.error) ||
          'AI subtask generation failed. Start the planner on port 8011 and set OPENAI_API_KEY in the root .env.',
        subtasks: [],
      });
    }

    const rawSubtasks = Array.isArray(data.subtasks) ? data.subtasks : [];
    const { assignment_external_id: key, inserted } = await replaceAssignmentSubtasks(db, uid, task, rawSubtasks);
    const ch = contentHashForTaskRow(task);
    await db.run('DELETE FROM ai_cache_assignment WHERE user_id = ? AND assignment_key = ?', uid, key);
    await db.run(
      `INSERT INTO ai_cache_assignment (user_id, assignment_key, content_hash, subtasks_json, meta_json, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
      uid,
      key,
      ch,
      JSON.stringify(rawSubtasks),
      JSON.stringify({ motivation, source: 'single_breakdown' }),
    );

    res.json({ success: true, assignment_external_id: key, subtasks: inserted });
  } catch (e) {
    console.error('assignment-breakdown:', e);
    res.status(500).json({ error: e instanceof Error ? e.message : 'Breakdown failed' });
  }
});

app.post('/api/ai/goal-tasks/regenerate', async (req, res) => {
  try {
    const db = await getDB();
    const uid = req.localUser.id;
    const user = await db.get('SELECT * FROM users WHERE id = ?', uid);
    const sideGoals = sideGoalsListFromUserRow(user);
    const motivation = Number.isFinite(Number(user?.motivation))
      ? Math.max(0, Math.min(100, Math.round(Number(user.motivation))))
      : 50;

    await db.run(
      'DELETE FROM ai_planning_items WHERE user_id = ? AND item_type = ?',
      uid,
      'goal_task',
    );

    if (sideGoals.length === 0) {
      return res.json({ success: true, tasks: [], message: 'No side goals to generate tasks for' });
    }

    let plannerRes;
    try {
      plannerRes = await postPlanner('/ai/goal-tasks', {
        side_goals: sideGoals,
        motivation,
      });
    } catch (netErr) {
      console.error('Planner unreachable (goal tasks):', netErr);
      return res.status(503).json({
        error: 'Planner service unreachable. Start the Python backend on port 8011.',
        tasks: [],
      });
    }
    const { ok, data } = plannerRes;
    if (!ok || !data || data.success === false) {
      return res.status(503).json({
        error: (data && data.error) || 'AI goal-task generation failed.',
        tasks: [],
      });
    }

    const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
    const inserted = [];
    for (const st of rawTasks) {
      const title = st.title != null ? String(st.title).trim() : '';
      if (!title) continue;
      const em = Number.isFinite(Number(st.estimated_minutes)) ? Math.round(Number(st.estimated_minutes)) : 40;
      const sortOrder = Number.isFinite(Number(st.sort_order)) ? Math.round(Number(st.sort_order)) : inserted.length;
      const desc = st.description != null ? String(st.description) : '';
      const sg = st.side_goal != null ? String(st.side_goal).trim() : '';
      const r = await db.run(
        `INSERT INTO ai_planning_items (user_id, item_type, assignment_external_id, assignment_title, side_goal, title, description, estimated_minutes, sort_order, due_iso)
         VALUES (?, 'goal_task', NULL, NULL, ?, ?, ?, ?, ?, NULL)`,
        uid,
        sg || null,
        title,
        desc || null,
        Math.max(15, Math.min(120, em)),
        sortOrder,
      );
      inserted.push({
        id: r.lastID,
        title,
        description: desc,
        estimated_minutes: Math.max(15, Math.min(120, em)),
        sort_order: sortOrder,
        side_goal: sg,
      });
    }

    const gh = goalsHashFromList(sideGoals, motivation);
    await db.run('DELETE FROM ai_cache_goals WHERE user_id = ?', uid);
    await db.run(
      `INSERT INTO ai_cache_goals (user_id, goals_hash, tasks_json, updated_at) VALUES (?, ?, ?, datetime('now'))`,
      uid,
      gh,
      JSON.stringify(rawTasks),
    );

    res.json({ success: true, tasks: inserted });
  } catch (e) {
    console.error('goal-tasks regenerate:', e);
    res.status(500).json({ error: e instanceof Error ? e.message : 'Regenerate failed' });
  }
});

app.get('*', (req, res) => {
  if (hasFrontendBuild) {
    return res.sendFile(frontendIndexFile);
  }

  res.status(404).json({
    error: 'Frontend build not found',
    message:
      'Run `npm --prefix frontend run build` for production, or use the Vite dev server at http://localhost:3000.'
  });
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
