// Opt-in model fallback: when a model family's quota is spent, serve its
// requests on another model instead of making the client wait for a reset.
//
// A Claude subscription meters some families in a weekly bucket of their own
// (`unified7dFable`), next to the shared weekly one. Once every account's
// family bucket is spent the pool cannot serve that family, though the same
// accounts still serve the others: the request gets the synthetic 429 (or the
// hold), and an unattended Claude Code waits on it for days. The client does
// not fall back by itself: its own `fallbackModel` does not cover a 429.
//
// With `modelFallback: { "fable": "claude-opus-5-5" }` the forwarder rewrites
// the request's `model` at that point and selects again, as for any request on
// that model (issue #798). Nothing else in the body changes. In particular the
// history keeps its thinking blocks: the API leaves out the ones the fallback
// model cannot read and reads them again once the conversation is back on the
// model that wrote them, so dropping them here would lose them for good.
//
// Two triggers:
// - The pool is dry for the request (forwardRequest's no-account branch, after
//   a banked reset and the `afterResets` reserve had their turn). Always on for
//   a configured family.
// - `maxPriority`: the family is served only by accounts at that priority or
//   better. Checked as a request arrives, so the fallback comes before the
//   accounts past it (API keys billed per token, say) are spent on the family.
//
// A conversation that fell back stays on the fallback until an account that
// may serve the family has real headroom again (`returnBelow`), not merely a
// sliver under its switch threshold: every change of model rebuilds the
// conversation's prompt cache, so one hovering at the threshold must not
// change model on every other turn.

import { modelFamily, familyLabel } from './model.js';
import { canServeProvider, DEFAULT_PROVIDER } from './provider.js';
import { safeLine } from './safe-text.js';

// Utilization under which an account counts as having headroom again for a
// conversation that fell back. A window that just reset reads near 0.
export const DEFAULT_RETURN_BELOW = 0.5;

// Conversations remembered as fallen back. Oldest out first: a forgotten one
// only loses its hysteresis.
const MAX_CONVERSATIONS = 4096;

/**
 * @typedef {{ to: string, maxPriority: number|null, returnBelow: number }} FallbackRule
 */

/**
 * `config.modelFallback`, normalised: family → rule. A value is the fallback
 * model's id, or `{ to, maxPriority?, returnBelow? }`. An entry that names no
 * model, or one of its own family, is ignored.
 * @param {any} config
 * @returns {Map<string, FallbackRule>}
 */
export function resolveModelFallback(config) {
  /** @type {Map<string, FallbackRule>} */
  const rules = new Map();
  const raw = config?.modelFallback;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return rules;
  for (const family of Object.keys(raw)) {
    const value = raw[family];
    const entry = typeof value === 'string' ? { to: value } : value;
    if (!entry || typeof entry !== 'object' || typeof entry.to !== 'string' || !entry.to) continue;
    const key = family.toLowerCase();
    if (modelFamily(entry.to) === key) continue;
    const { maxPriority, returnBelow } = entry;
    rules.set(key, {
      to: entry.to,
      maxPriority: typeof maxPriority === 'number' && Number.isFinite(maxPriority) ? maxPriority : null,
      returnBelow: typeof returnBelow === 'number' && returnBelow > 0 && returnBelow <= 1 ? returnBelow : DEFAULT_RETURN_BELOW,
    });
  }
  return rules;
}

/**
 * Which conversations are on a fallback, and whether a family is in a fallback
 * episode at all (for the two log lines that open and close one). One per
 * server.
 */
export class ModelFallbackState {
  constructor() {
    /** @type {Map<string, string>} conversation → the family it fell back from */
    this.conversations = new Map();
    /** @type {Set<string>} families with an episode open */
    this.episodes = new Set();
  }

  /** @param {string|null|undefined} pinKey @param {string} family */
  fellBack(pinKey, family) {
    return !!pinKey && this.conversations.get(pinKey) === family;
  }

  /**
   * A request of `family` was moved to `to`.
   * @param {string|null|undefined} pinKey @param {string} family @param {string} to
   */
  enter(pinKey, family, to) {
    if (pinKey) {
      this.conversations.delete(pinKey);
      this.conversations.set(pinKey, family);
      if (this.conversations.size > MAX_CONVERSATIONS) {
        const oldest = this.conversations.keys().next().value;
        if (oldest !== undefined) this.conversations.delete(oldest);
      }
    }
    if (!this.episodes.has(family)) {
      this.episodes.add(family);
      console.log(`[TeamClaude] ${familyLabel(family)} quota is spent — serving ${familyLabel(family)} requests on "${safeLine(to, 64)}" (modelFallback)`);
    }
  }

  /**
   * A request of `family` is being served on its own model.
   * @param {string|null|undefined} pinKey @param {string} family
   */
  leave(pinKey, family) {
    // The episode closes when a conversation that fell back returns, which
    // takes real headroom. One that never fell back says nothing about it: it
    // may be on the last sliver under a switch threshold.
    const returned = pinKey ? this.conversations.delete(pinKey) && true : true;
    if (pinKey && !returned) return;
    if (this.episodes.delete(family)) {
      console.log(`[TeamClaude] ${familyLabel(family)} quota is back — serving ${familyLabel(family)} requests on their own model again`);
    }
  }
}

/** @type {WeakMap<object, ModelFallbackState>} */
const STATES = new WeakMap();

/**
 * The fallback record of one fleet: the server and its MITM listeners forward
 * for the same account manager, and a conversation is on one model for all.
 * @param {object} accountManager
 * @returns {ModelFallbackState}
 */
export function modelFallbackStateFor(accountManager) {
  let state = STATES.get(accountManager);
  if (!state) STATES.set(accountManager, state = new ModelFallbackState());
  return state;
}

/**
 * How much of the weekly bucket that meters `model`'s family the account has
 * spent, 0 when it reports none (an API key). The family's own bucket, not the
 * higher of it and the shared weekly: the shared one is spent by every model,
 * so an account busy with the fallback would never read as having headroom.
 * @param {Record<string, any>} accountManager
 * @param {Record<string, any>} account
 * @param {string} model
 */
function familyUtilization(accountManager, account, model) {
  const value = account.quota?.[accountManager._weeklyBucketFor(model)];
  return typeof value === 'number' ? value : 0;
}

/**
 * The model a request should be moved to, or null to leave it alone.
 *
 * `poolDry` is the no-account branch asking: selection has already said no
 * account can serve the request's model. Without it this is the arrival check,
 * which only a rule with `maxPriority` has (see the header).
 *
 * Either way the fallback model must be servable right now. When it is not
 * (the shared weekly or the 5-hour bucket is what bars the accounts, a
 * credential, a cooldown), the request keeps its model and takes the ordinary
 * wait, whose reset is the one it actually needs.
 *
 * The advisor is not asked about: a request whose advisor no account can serve
 * is routed by its own model alone (selection's rule), and the advisor of a
 * request whose family is spent is usually of that same family.
 *
 * @param {Record<string, any>} accountManager
 * @param {Map<string, FallbackRule>} rules
 * @param {ModelFallbackState|null|undefined} state
 * @param {{ model?: string|null, provider?: string|null, pinKey?: string|null, pinnedIndex?: number|null, tried?: Set<any>, reserveOpen?: boolean }} ctx
 * @param {{ poolDry?: boolean }} [opts]
 * @returns {{ family: string, to: string }|null}
 */
export function modelFallbackFor(accountManager, rules, state, ctx, { poolDry = false } = {}) {
  if (!rules?.size || typeof ctx.model !== 'string' || !ctx.model) return null;
  // A pin names its account; it is not rerouted, and neither is its model.
  if (ctx.pinnedIndex != null) return null;
  const provider = ctx.provider || DEFAULT_PROVIDER;
  if (provider !== DEFAULT_PROVIDER) return null;
  const model = ctx.model;
  const family = modelFamily(model);
  const rule = rules.get(family);
  if (!rule) return null;
  /** @type {Record<string, any>[]} */
  const accounts = (accountManager.accounts || []).filter((/** @type {Record<string, any>} */ a) => canServeProvider(a, provider));

  if (!poolDry) {
    // A conversation already on the fallback is asked on arrival whatever the
    // rule, for the headroom test below.
    const sticky = !!state?.fellBack(ctx.pinKey, family);
    if (rule.maxPriority == null && !sticky) return null;
    const max = rule.maxPriority ?? Infinity;
    const own = accounts.some(a => (a.priority || 0) <= max
      && !ctx.tried?.has(a)
      && accountManager._isAvailable(a, model)
      && (!sticky || familyUtilization(accountManager, a, model) < rule.returnBelow));
    if (own) return null;
  }

  // Not `tried`: an account that just refused this request's family is exactly
  // the one that may serve the fallback (the forwarder forgets those attempts).
  // Nor a last-resort account (`afterResets`) while selection still holds it
  // back: a request that only the reserve could serve keeps its model, so the
  // banked reset spent ahead of the reserve is its own family's.
  if (!accounts.some(a => (!a.afterResets || ctx.reserveOpen) && accountManager._isAvailable(a, rule.to))) return null;
  return { family, to: rule.to };
}

/**
 * The `x-teamclaude-model-fallback` response header: `<requested>; to=<served>`.
 * The requested name is the client's own text and the served one the
 * operator's: a control or non-Latin-1 character in either would make
 * writeHead throw once upstream has already answered, so each is reduced to
 * visible ASCII (and loses `;`, the separator) and bounded.
 * @param {unknown} from the model the client asked for
 * @param {unknown} to the model that served
 * @returns {string}
 */
export function modelFallbackHeader(from, to) {
  const name = (/** @type {unknown} */ v) => String(v ?? '').replace(/[^\x21-\x7e]|;/g, '?').slice(0, 128);
  return `${name(from)}; to=${name(to)}`;
}
