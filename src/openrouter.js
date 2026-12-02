// The operator's OpenRouter account at a glance: credit balance, spend, tokens,
// requests and the models used, for the dashboard's OpenRouter page.
//
// This is a read-only view, not a provider. OpenRouter shows balance and
// activity only to a management key (a read-only one is enough), so the key
// kept under `config.openRouter.managementKey` is a different thing from an
// inference key and is sent nowhere but openrouter.ai. Nothing runs in the
// background: the reader fetches only when the page asks, and keeps each
// answer for a minute so a page left open does not hammer the account.
//
// API (https://openrouter.ai/docs, read 2026-12-01):
//   GET /api/v1/credits   -> { data: { total_credits, total_usage } }, USD.
//   GET /api/v1/activity  -> { data: [row] }, the last 30 completed UTC days,
//     one row per (date, model, endpoint). `usage` is OpenRouter credits,
//     `byok_usage_inference` is spend on the user's own provider keys.
//     Reasoning tokens are inside completion tokens and cached tokens inside
//     prompt tokens, so neither is added to a token total again.
//   Errors are { error: { code, message } }.

import { proxyFetch } from './upstream-fetch.js';
import { readJsonBounded } from './backend-quota.js';
import { safeLine } from './safe-text.js';

const OPENROUTER_API = 'https://openrouter.ai/api/v1';
const CREDITS_LIMIT = 64 * 1024;
const ACTIVITY_LIMIT = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const FRAME_DAYS = 30;
const DAY_MS = 86_400_000;
const NAME_MAX = 120;

/**
 * @typedef {{ purchased: number, used: number, remaining: number }} OpenRouterCredits
 * @typedef {{ requests: number, promptTokens: number, completionTokens: number, reasoningTokens: number, cachedTokens: number, cost: number, byokCost: number }} OpenRouterTotals
 * @typedef {OpenRouterTotals & { model: string, providers: string[] }} OpenRouterModel
 * @typedef {{ date: string, requests: number, tokens: number, cost: number }} OpenRouterDay   tokens = prompt + completion
 * @typedef {{ days: OpenRouterDay[], models: OpenRouterModel[], total: OpenRouterTotals }} OpenRouterActivity
 * @typedef {{ error: string, status: number|null }} OpenRouterFailure
 * @typedef {{ configured: false }
 *   | { configured: true, at: number, credits: OpenRouterCredits | OpenRouterFailure, activity: OpenRouterActivity | OpenRouterFailure }} OpenRouterStats
 */

/** @returns {OpenRouterTotals} */
function emptyTotals() {
  return { requests: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cost: 0, byokCost: 0 };
}

/** A number from the reply counts only when it is finite and not negative. */
function amount(/** @type {unknown} */ v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** @param {string} iso  YYYY-MM-DD */
function dayMs(iso) {
  return Date.parse(`${iso}T00:00:00Z`);
}

/**
 * Sum the rows of OpenRouter's activity reply per model and per UTC day.
 * The day frame is the 30 days ending yesterday, widened to hold any row
 * outside it, so every kept row lands in a day and the days add up to `total`.
 * A row without a readable date is dropped.
 *
 * @param {unknown} rows
 * @param {number} now  ms since the epoch
 * @returns {OpenRouterActivity}
 */
export function summarizeActivity(rows, now) {
  const total = emptyTotals();
  /** @type {Map<string, OpenRouterModel>} */
  const models = new Map();
  /** @type {Map<string, OpenRouterDay>} */
  const days = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const date = typeof row?.date === 'string' ? row.date.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(dayMs(date))) continue;
    const slug = [row.model, row.model_permaslug].find((s) => typeof s === 'string' && s.trim());
    const name = safeLine(slug ?? 'unknown', NAME_MAX) || 'unknown';
    const part = {
      requests: amount(row.requests),
      promptTokens: amount(row.prompt_tokens),
      completionTokens: amount(row.completion_tokens),
      reasoningTokens: amount(row.reasoning_tokens),
      cachedTokens: amount(row.cached_tokens),
      cost: amount(row.usage),
      byokCost: amount(row.byok_usage_inference),
    };
    let model = models.get(name);
    if (!model) models.set(name, model = { model: name, providers: [], ...emptyTotals() });
    const provider = typeof row.provider_name === 'string' ? safeLine(row.provider_name, NAME_MAX) : '';
    if (provider && !model.providers.includes(provider)) model.providers.push(provider);
    let day = days.get(date);
    if (!day) days.set(date, day = { date, requests: 0, tokens: 0, cost: 0 });
    day.requests += part.requests;
    day.tokens += part.promptTokens + part.completionTokens;
    day.cost += part.cost;
    for (const sink of [total, model]) {
      for (const k of /** @type {(keyof OpenRouterTotals)[]} */ (Object.keys(part))) sink[k] += part[k];
    }
  }

  // Zero-fill from the earlier of the frame start and the first row.
  const yesterday = Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;
  const sorted = [...days.keys()].sort();
  const first = Math.min(yesterday - (FRAME_DAYS - 1) * DAY_MS, sorted.length ? dayMs(sorted[0]) : Infinity);
  const last = Math.max(yesterday, sorted.length ? dayMs(sorted[sorted.length - 1]) : -Infinity);
  /** @type {OpenRouterDay[]} */
  const frame = [];
  for (let t = first; t <= last; t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    frame.push(days.get(date) ?? { date, requests: 0, tokens: 0, cost: 0 });
  }

  const list = [...models.values()];
  for (const m of list) m.providers.sort();
  list.sort((a, b) => b.cost - a.cost || b.requests - a.requests || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return { days: frame, models: list, total };
}

/**
 * @param {number|null} status
 * @param {unknown} detail
 * @returns {OpenRouterFailure}
 */
function failure(status, detail) {
  if (status === 401) return { status, error: 'OpenRouter did not accept this key. Check that it was copied whole and has not been deleted.' };
  if (status === 403) return { status, error: 'This key cannot read account stats. OpenRouter shows balance and activity only to a management key; a read-only one is enough.' };
  if (status === null) return { status, error: `Could not reach OpenRouter: ${safeLine(detail, NAME_MAX * 2)}` };
  const message = safeLine(detail ?? '', NAME_MAX * 2);
  return { status, error: `OpenRouter answered HTTP ${status}${message ? `: ${message}` : ''}` };
}

const MISUNDERSTOOD = 'OpenRouter sent a reply this version does not understand.';

/**
 * GET one endpoint and return its parsed `data`, or a failure.
 * @param {typeof proxyFetch} fetchImpl
 * @param {string} path
 * @param {string} key
 * @param {number} limit
 * @returns {Promise<{ data: any } | OpenRouterFailure>}
 */
async function get(fetchImpl, path, key, limit) {
  let res;
  try {
    res = await fetchImpl(`${OPENROUTER_API}${path}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (/** @type {any} */ err) {
    return failure(null, err?.message || String(err));
  }
  /** @type {any} */ let body;
  try { body = await readJsonBounded(res, limit); } catch { body = undefined; }
  if (!res.ok) return failure(res.status, body?.error?.message);
  if (!body || typeof body !== 'object' || body.data == null || typeof body.data !== 'object') return { status: res.status, error: MISUNDERSTOOD };
  return { data: body.data };
}

/** @param {typeof proxyFetch} fetchImpl @param {string} key @returns {Promise<OpenRouterCredits | OpenRouterFailure>} */
async function readCredits(fetchImpl, key) {
  const r = await get(fetchImpl, '/credits', key, CREDITS_LIMIT);
  if ('error' in r) return r;
  const { total_credits: bought, total_usage: spent } = r.data;
  if (typeof bought !== 'number' || typeof spent !== 'number' || !Number.isFinite(bought) || !Number.isFinite(spent)) {
    return { status: 200, error: MISUNDERSTOOD };
  }
  return { purchased: bought, used: spent, remaining: bought - spent };
}

/** @param {typeof proxyFetch} fetchImpl @param {string} key @returns {Promise<OpenRouterActivity | OpenRouterFailure>} */
async function readActivity(fetchImpl, key) {
  const r = await get(fetchImpl, '/activity', key, ACTIVITY_LIMIT);
  if ('error' in r) return r;
  // An activity reply is a list; `get` accepts any object, so check here.
  if (!Array.isArray(r.data)) return { status: 200, error: MISUNDERSTOOD };
  return summarizeActivity(r.data, Date.now());
}

/**
 * A reader that fetches the stats for a management key on demand and reuses
 * each key's result for `ttlMs`, failures included, so a broken key is not
 * retried on every page load. A different key fetches afresh.
 *
 * @param {{ fetchImpl?: typeof proxyFetch, ttlMs?: number }} [opts]
 * @returns {{ read: (key: string|undefined|null) => Promise<OpenRouterStats> }}
 */
export function createOpenRouterReader({ fetchImpl = proxyFetch, ttlMs = 60_000 } = {}) {
  /** @type {{ key: string, expires: number, result: Promise<OpenRouterStats> } | null} */
  let cached = null;
  return {
    async read(key) {
      if (typeof key !== 'string' || !key) return { configured: false };
      const now = Date.now();
      if (cached && cached.key === key && cached.expires > now) return cached.result;
      const result = Promise.all([readCredits(fetchImpl, key), readActivity(fetchImpl, key)])
        .then(([credits, activity]) => /** @type {OpenRouterStats} */ ({ configured: true, at: Date.now(), credits, activity }));
      cached = { key, expires: now + ttlMs, result };
      return result;
    },
  };
}
