// Health Connect WRITE (Android app only): the app's own meals and strength workouts, so other apps (the
// game "71") can read them. Only two kinds are ever written:
//   food entry        → NutritionRecord (kcal + protein) at the entry's time (12:00 when it has none), 1 minute;
//   strength workout  → ExerciseSession STRENGTH_TRAINING, one per day with any exercise logged, 30 minutes.
// Steps, sleep and cycling are never written (they come from Garmin through Health Connect): no loops.
// Every record carries clientRecordId "70-" + entry id, so writes are idempotent upserts; an edit re-writes
// the record, a deleted entry deletes it. What was written is remembered on the device only (nativeStore,
// never in backups) as { cid: fingerprint }, so a pass sends only the differences.
// The first time a write permission is granted, the last 30 days are backfilled.
// No Health Connect, no permission or any error: nothing happens and the app works exactly as before.
import { getState, uid, save } from './storage.js';
import { todayKey, addDays } from './dates.js';
import { call, nativeStore, setNativeStore, isNative } from './native.js';
import { healthStatus } from './health.js';

export const BACKFILL_DAYS = 30;
export const WORKOUT_MIN = 30;
const MIN = 60000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const at = (k, hhmm) => new Date(`${k}T${hhmm}:00`).getTime();
const foodCid = (f) => `70-${f.id}`;
const workoutCid = (k) => `70-workout-${k}`;

/** True when the day has any exercise logged (a done set, seconds or reps). */
export function hasWorkout(day) {
  return Object.values(day?.exercises || {}).some((e) => e && typeof e === 'object'
    && ((e.sets || []).some((s) => s?.done) || Number(e.seconds) > 0 || Number(e.reps) > 0));
}

/**
 * Give every food entry from `from` on a stable id (unique across all days). Older days are left as they
 * are. Returns true when the state changed (and was saved).
 */
export function ensureFoodIds(from) {
  const s = getState();
  const seen = new Set();
  let changed = false;
  for (const k of Object.keys(s.days).sort()) {
    for (const f of s.days[k].food || []) {
      const dup = f.id && seen.has(f.id);
      if ((!f.id && k >= from) || dup) { f.id = uid(); changed = true; }
      if (f.id) seen.add(f.id);
    }
  }
  if (changed) save();
  return changed;
}

/**
 * The records the app's data asks for: Map cid → record. A record is wanted when its day is on or after the
 * kind's backfill start, or when it was written before (so old edits / deletes still reach Health Connect).
 * hc = { fromN, fromE, written, wtime } (device store); now = the clock, for a new workout's time today.
 */
export function wantedRecords(hc, today = todayKey(), now = Date.now()) {
  const out = new Map();
  const written = hc.written || {};
  for (const [k, day] of Object.entries(getState().days)) {
    if (hc.fromN) {
      for (const f of day.food || []) {
        if (!f.id) continue;
        const cid = foodCid(f);
        if (!(k >= hc.fromN || cid in written)) continue;
        const kcal = Math.max(0, Math.round((Number(f.kcal) || 0) * 10) / 10);
        const protein = Math.max(0, Math.round((Number(f.protein) || 0) * 10) / 10);
        if (!(kcal > 0 || protein > 0)) continue; // water / zero entries are not meals
        const start = at(k, TIME_RE.test(f.time) ? f.time : '12:00');
        out.set(cid, { kind: 'nutrition', cid, start, end: start + MIN, kcal, protein, name: String(f.name || '').slice(0, 200) });
      }
    }
    if (hc.fromE && hasWorkout(day)) {
      const cid = workoutCid(k);
      if (!(k >= hc.fromE || cid in written)) continue;
      let start = hc.wtime?.[k];
      if (!Number.isFinite(start)) {
        // No time is stored with a workout: today's starts 30 minutes before it was first seen (not before
        // midnight); a past day's (backfill) at 18:00.
        start = k === today ? Math.max(at(k, '00:00'), now - WORKOUT_MIN * MIN) : at(k, '18:00');
      }
      out.set(cid, { kind: 'exercise', cid, start, end: start + WORKOUT_MIN * MIN, title: 'אימון כוח' });
    }
  }
  return out;
}

const fingerprint = (r) => JSON.stringify(r.kind === 'nutrition' ? [r.start, r.kcal, r.protein, r.name] : [r.start]);

/** The difference between the wanted records and what was written: { upsert: [rec], remove: [{ kind, cid }] }. */
export function diffRecords(wanted, written = {}, kinds = { nutrition: true, exercise: true }) {
  const upsert = [...wanted.values()].filter((r) => kinds[r.kind] && written[r.cid]?.f !== fingerprint(r));
  const remove = Object.entries(written).filter(([cid, w]) => kinds[w.kind] && !wanted.has(cid)).map(([cid, w]) => ({ kind: w.kind, cid }));
  return { upsert, remove };
}

let running = null;
let again = false;

/**
 * One write pass (serialized: a call during a pass runs once more after it). Resolves the number of
 * records written + deleted (0 when unavailable, not connected or without write permission). Never throws.
 */
export function pushHealth(today = todayKey(), now = Date.now()) {
  if (running) { again = true; return running; }
  running = (async () => {
    let n = 0;
    do {
      again = false;
      n += await pushOnce(today, now).catch(() => 0);
    } while (again);
    return n;
  })().finally(() => { running = null; });
  return running;
}

async function pushOnce(today, now) {
  if (!isNative() || !nativeStore().hc?.connected) return 0;
  const { available, granted } = await healthStatus();
  const kinds = { nutrition: granted.includes('nutrition_write'), exercise: granted.includes('exercise_write') };
  if (!available || !(kinds.nutrition || kinds.exercise)) return 0;

  // First grant of each write permission → backfill the last 30 days from then on.
  const from = addDays(today, -(BACKFILL_DAYS - 1));
  let hc = { written: {}, wtime: {}, ...(nativeStore().hcw || {}) };
  if (kinds.nutrition && !hc.fromN) hc.fromN = from;
  if (kinds.exercise && !hc.fromE) hc.fromE = from;
  setNativeStore({ hcw: hc });

  if (hc.fromN) ensureFoodIds(hc.fromN);
  const wanted = wantedRecords(hc, today, now);
  // Keep a workout's time stable once chosen (edits keep it; a deleted workout forgets it).
  const wtime = {};
  for (const r of wanted.values()) if (r.kind === 'exercise') wtime[r.cid.slice('70-workout-'.length)] = r.start;
  hc = { ...hc, wtime };
  setNativeStore({ hcw: hc });

  const { upsert, remove } = diffRecords(wanted, hc.written, kinds);
  if (!upsert.length && !remove.length) return 0;
  const version = now;
  const res = await call('HealthConnect', 'writeRecords', {
    nutrition: upsert.filter((r) => r.kind === 'nutrition').map(({ cid, start, end, kcal, protein, name }) => ({ cid, version, start, end, kcal, protein, name })),
    exercise: upsert.filter((r) => r.kind === 'exercise').map(({ cid, start, end, title }) => ({ cid, version, start, end, title })),
    deleteNutrition: remove.filter((r) => r.kind === 'nutrition').map((r) => r.cid),
    deleteExercise: remove.filter((r) => r.kind === 'exercise').map((r) => r.cid),
  });
  const done = new Set(res?.written || []), gone = new Set(res?.deleted || []);
  const written = { ...(nativeStore().hcw?.written || {}) };
  for (const r of upsert) if (done.has(r.cid)) written[r.cid] = { kind: r.kind, f: fingerprint(r) };
  for (const r of remove) if (gone.has(r.cid)) delete written[r.cid];
  setNativeStore({ hcw: { ...nativeStore().hcw, written } });
  return done.size + gone.size;
}

let timer = null;
/** Debounced write pass after data changes (Android app only). */
export function schedulePush(delay = 1500) {
  if (!isNative()) return;
  clearTimeout(timer);
  timer = setTimeout(() => { pushHealth(); }, delay);
}
