// v3.1.0: Health Connect WRITE (tests/capmock.js keeps a fake store of the app's records by clientRecordId):
// meals → NutritionRecord, strength days → ExerciseSession STRENGTH_TRAINING, "70-" + id upserts, edit / delete
// follow, 30-day backfill on first grant, never steps / sleep / cycling, denied / missing = silent no-op,
// backup restore keeps the ids (no duplicates).
import { chromium } from 'playwright';
import fs from 'fs';

const BASE = process.env.BASE || 'http://127.0.0.1:8765/70/';
const MOCK = fs.readFileSync(new URL('./capmock.js', import.meta.url), 'utf8');
const b = await chromium.launch();
let fails = 0; const step = async (l, fn) => { try { await fn(); console.log('OK  ', l); } catch (e) { fails++; console.log('FAIL', l, '-', e.message.split('\n')[0]); } };
const errors = [];
const DAY = 86400000;
const key = (o = 0) => { const d = new Date(Date.now() - o * DAY); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const T = key(0);
const eq = (a, e, what) => { if (JSON.stringify(a) !== JSON.stringify(e)) throw new Error(`${what}: ${JSON.stringify(a)} ≠ ${JSON.stringify(e)}`); };
const SETTINGS = { coach: { enabled: false }, theme: 'flame', startWeight: 90, targetWeight: 80, proteinTarget: 150, stepsTarget: 10000, rideGoalKm: 45, climbsTarget: 6, floorsRegular: 6, floorsRoof: 10, sleepTarget: 8, waterTarget: 2500 };
const STATE = (days = {}, settings = {}, meta = {}) => ({
  schemaVersion: 4, settings: { ...SETTINGS, ...settings }, exercises: [{ id: 'e1', name: 'פלאנק', type: 'timed', sets: null, reps: null, seconds: 2, weight: null, order: 0, archived: false }],
  mealPresets: [], customFoods: [], foodMemory: {}, weights: [], photoSessions: [],
  meta: { lastSeenLevel: 99, seenBadges: [], lastBackupAt: new Date().toISOString(), appBannerDismissed: true, ...meta },
  days: Object.fromEntries(Object.entries(days).map(([o, d]) => [key(Number(o)), { rest: false, steps: null, climbs: [], rides: [], exercises: {}, food: [], sleep: null, naps: [], water: [], breathing: [], descents: [], ...d }])),
});

/** A page with (native) or without (web) the mocked bridge, seeded with `state`. */
async function open({ native = true, state = STATE(), init = {}, ctxOpts = {}, beforeGoto } = {}) {
  const ctx = await b.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, ...ctxOpts });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text()) && errors.push(m.text()));
  await ctx.addInitScript(([s]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('seventy.v1', s); sessionStorage.setItem('seeded', '1'); } }, [JSON.stringify(state)]);
  if (native) {
    await ctx.addInitScript((init) => { window.__capInit = init; }, init);
    await ctx.addInitScript(MOCK);
  }
  // No real GitHub calls from tests: the release check gets "no newer version" unless a test overrides it.
  await ctx.route('https://api.github.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tag_name: 'v3.0.0', assets: [] }) }));
  if (beforeGoto) await beforeGoto(ctx, p);
  await p.goto(BASE);
  await p.waitForTimeout(700);
  return { ctx, p };
}
const cap = (p, fn) => p.evaluate(fn);
const calls = (p, plugin, method) => p.evaluate(([pl, m]) => window.__cap.calls.filter((c) => c.plugin === pl && (!m || c.method === m)), [plugin, method]);
const mod = (p, file, fn, ...args) => p.evaluate(async ([file, fn, args]) => (await import(file))[fn](...args), [file, fn, args]);
const state = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('seventy.v1')));

const ALL = ['steps', 'sleep', 'exercise', 'nutrition_write', 'exercise_write'];
const store = (p) => p.evaluate(() => JSON.parse(JSON.stringify(window.__cap.hc.store || {})));
const push = (p) => mod(p, './js/healthWrite.js', 'pushHealth');
const writes = (p) => calls(p, 'HealthConnect', 'writeRecords');
const food = (name, kcal, protein, time) => ({ name, grams: 100, kcal, protein, source: 'manual', ...(time ? { time } : {}) });
const SEED = () => STATE({
  0: { food: [food('ביצה', 78, 6.3, '08:30'), food('מים', 0, 0, '09:00'), food('חזה עוף', 165, 31)], exercises: { e1: { seconds: 60, weight: null } }, steps: 5000 },
  1: { exercises: { e1: { seconds: 0 } }, rides: [{ km: 20, minutes: 60 }], sleep: { bed: '23:00', wake: '07:00' } },
  5: { food: [food('יוגורט', 120, 10, '10:00')], exercises: { e2: { sets: [{ reps: 10, weight: 20, done: true }] } } },
  40: { food: [food('ישן', 300, 20, '12:00')], exercises: { e1: { seconds: 90 } } },
});

await step('connect → backfill 30 days: meals as nutrition (kcal + protein, at their time), strength days as STRENGTH_TRAINING 30 min; nothing else', async () => {
  const { ctx, p } = await open({ state: SEED(), init: { hc: { available: true, granted: ALL, data: { steps: [], sleep: [], exercise: [] } } } });
  await p.click('.tab[data-tab=settings]'); await p.waitForTimeout(300);
  await p.click('[data-action=hc-connect]'); await p.waitForTimeout(1200);
  const s = await state(p), st = await store(p);
  const ids = s.days[T].food.map((f) => f.id);
  if (!ids.every((x) => typeof x === 'string' && x)) throw new Error('food ids');
  eq(s.days[key(40)].food[0].id, undefined, 'older than 30 days untouched');
  eq(Object.keys(st).sort(), [`70-${ids[0]}`, `70-${ids[2]}`, `70-${s.days[key(5)].food[0].id}`, `70-workout-${T}`, `70-workout-${key(5)}`].sort(), 'records (no water, no empty day, no day 40)');
  const egg = st[`70-${ids[0]}`];
  eq([egg.kind, egg.kcal, egg.protein, egg.name, egg.start, egg.end - egg.start], ['nutrition', 78, 6.3, 'ביצה', new Date(`${T}T08:30:00`).getTime(), 60000], 'egg');
  eq(st[`70-${ids[2]}`].start, new Date(`${T}T12:00:00`).getTime(), 'no time → 12:00');
  const w5 = st[`70-workout-${key(5)}`];
  eq([w5.kind, w5.type, w5.start, w5.end - w5.start], ['exercise', 'strength_training', new Date(`${key(5)}T18:00:00`).getTime(), 30 * 60000], 'past workout');
  if (!Object.keys(st).every((c) => c.startsWith('70-'))) throw new Error('cid prefix');
  // Steps / sleep / rides never written: the plugin call has only nutrition + exercise (strength)
  for (const c of await writes(p)) eq(Object.keys(c.options).sort(), ['deleteExercise', 'deleteNutrition', 'exercise', 'nutrition'], 'payload kinds');
  // Idempotent: another pass writes nothing
  const n = (await writes(p)).length;
  eq(await push(p), 0, 'nothing new');
  eq((await writes(p)).length, n, 'no extra call');
  await ctx.close();
});

await step('edit updates the same record, delete deletes it, a new entry is written; workout time stays stable', async () => {
  const { ctx, p } = await open({ state: SEED(), init: { hc: { available: true, granted: ALL, data: { steps: [], sleep: [], exercise: [] } } } });
  await p.evaluate(async () => { const st = await import('./js/native.js'); st.setNativeStore({ hc: { connected: true, granted: ['steps'] } }); });
  await push(p);
  const id0 = (await state(p)).days[T].food[0].id;
  const wStart = (await store(p))[`70-workout-${T}`].start;
  // Edit (kcal + time) → upsert, same cid
  await p.evaluate(async (k) => (await import('./js/storage.js')).updateDay(k, (d) => { d.food[0].kcal = 90; d.food[0].time = '07:15'; }), T);
  await p.waitForTimeout(2200);
  let st = await store(p);
  eq([st[`70-${id0}`].kcal, st[`70-${id0}`].start], [90, new Date(`${T}T07:15:00`).getTime()], 'edit');
  eq(Object.keys(st).length, 5, 'no duplicate');
  // Delete the food entry through the app (food screen delete) → record deleted
  await p.evaluate(async (k) => (await import('./js/storage.js')).updateDay(k, (d) => d.food.splice(0, 1)), T);
  await p.waitForTimeout(2200);
  st = await store(p);
  eq(st[`70-${id0}`], undefined, 'deleted');
  // New entry → id + record
  await p.evaluate(async (k) => (await import('./js/storage.js')).updateDay(k, (d) => d.food.push({ name: 'טונה', grams: 100, kcal: 116, protein: 26, source: 'manual', time: '13:00' })), T);
  await p.waitForTimeout(2200);
  const nid = (await state(p)).days[T].food.at(-1).id;
  eq((await store(p))[`70-${nid}`]?.protein, 26, 'new written');
  eq((await store(p))[`70-workout-${T}`].start, wStart, 'workout time stable');
  // Strength removed for the day → workout record deleted
  await p.evaluate(async (k) => (await import('./js/storage.js')).updateDay(k, (d) => { d.exercises = {}; }), key(5));
  await p.waitForTimeout(2200);
  eq((await store(p))[`70-workout-${key(5)}`], undefined, 'workout deleted');
  eq(errors, [], 'no errors');
  await ctx.close();
});

await step('backup restore on the new version: identical data (ids kept), no duplicate records; an old backup without ids replaces, not duplicates', async () => {
  const { ctx, p } = await open({ state: SEED(), init: { hc: { available: true, granted: ALL, data: { steps: [], sleep: [], exercise: [] } } } });
  await p.evaluate(async () => (await import('./js/native.js')).setNativeStore({ hc: { connected: true, granted: ['steps'] } }));
  await push(p);
  const backup = await p.evaluate(() => localStorage.getItem('seventy.v1'));
  const before = await store(p);
  // Restore the same backup (the app's restore path) → byte-identical state, same records
  await p.evaluate(async (t) => (await import('./js/export.js')).restoreBackup(JSON.parse(t)), backup);
  await p.waitForTimeout(2200);
  eq(await p.evaluate(() => localStorage.getItem('seventy.v1')), backup, 'restored identical');
  eq(Object.keys(await store(p)).sort(), Object.keys(before).sort(), 'same records');
  // A backup from v3.0.1 (no ids) → the same meals, re-keyed: still one record per meal
  await p.evaluate(async (t) => (await import('./js/export.js')).restoreBackup(JSON.parse(t)), JSON.stringify(SEED()));
  await p.waitForTimeout(2200);
  const st = await store(p);
  eq(Object.keys(st).length, Object.keys(before).length, 'no duplicates');
  eq(Object.values(st).filter((r) => r.kind === 'nutrition').map((r) => r.name).sort(), ['ביצה', 'חזה עוף', 'יוגורט'].sort(), 'meals');
  // The restore UI (file picker) still works in the app
  await p.click('.tab[data-tab=settings]'); await p.waitForTimeout(300);
  const file = `${process.env.TEST_OUT || '.'}/hc-backup.json`;
  fs.writeFileSync(file, backup);
  await p.setInputFiles('[data-file]', file); await p.waitForSelector('.sheet .btn.danger, .sheet .btn.primary');
  await p.click('.sheet .btn.danger, .sheet .btn.primary'); await p.waitForTimeout(600);
  eq(JSON.stringify((await state(p)).days), JSON.stringify(JSON.parse(backup).days), 'UI restore');
  await ctx.close();
});

await step('denied write permission / Health Connect missing / web: silent, no writes, app unchanged', async () => {
  for (const hc of [{ available: true, granted: ['steps', 'sleep', 'exercise'] }, { available: true, granted: [] }, { available: false, granted: [] }]) {
    const { ctx, p } = await open({ state: SEED(), init: { hc: { ...hc, data: { steps: [], sleep: [], exercise: [] } } } });
    await p.click('.tab[data-tab=settings]'); await p.waitForTimeout(300);
    await p.click('[data-action=hc-connect]'); await p.waitForTimeout(800);
    eq(await push(p), 0, 'no-op');
    eq((await writes(p)).length, 0, 'no write calls');
    eq((await state(p)).days[T].food.map((f) => f.id), [undefined, undefined, undefined], 'data untouched');
    await ctx.close();
  }
  const { ctx, p } = await open({ native: false, state: SEED() });
  eq(await push(p), 0, 'web no-op');
  eq((await state(p)).days[T].food[0].id, undefined, 'web data untouched');
  await ctx.close();
});

console.log(errors.length ? 'errors: ' + errors.join(' | ') : 'errors: none');
await b.close();
if (errors.length) fails++;
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
