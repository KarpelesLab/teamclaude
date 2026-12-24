// Account rows as a version without `resetMarks` saved them, each written by
// running that version. `from`, `end` and `writerEnd` are
// minutes after NOW (quota-table.js): when the row is restored, when the account
// is then free, and when it was free in that version, null for never.
/** @type {{ name: string, entry: 'claude'|'fable'|'codex', from: number, writerEnd: number|null, end: number, quota: Record<string, any> }[]} */
export const SAVED_QUOTAS = [
  { name: 'a reading with no reset', entry: 'claude', from: 1, writerEnd: null, end: 300,
    quota: { unified5h: 0.99, unified5hSeenAt: 1793620800000, sessionWindowStated: true, weeklyWindowStated: false } },
  { name: 'a reading with a reset', entry: 'claude', from: 1, writerEnd: 240, end: 240,
    quota: { unified5h: 0.99, unified5hReset: 1793635200000, unified5hSeenAt: 1793620800000, sessionWindowStated: true, weeklyWindowStated: false } },
  { name: 'a sooner lone reset after a stated one', entry: 'claude', from: 6, writerEnd: 40, end: 40,
    quota: { unified5h: 0.99, unified5hReset: 1793623200000, unified5hSeenAt: 1793620800000, sessionWindowStated: true, weeklyWindowStated: false } },
  { name: 'a later lone reset after a stated one', entry: 'claude', from: 6, writerEnd: 240, end: 240,
    quota: { unified5h: 0.99, unified5hReset: 1793635200000, unified5hSeenAt: 1793620800000, sessionWindowStated: true, weeklyWindowStated: false } },
  { name: 'a refusal with no reset', entry: 'claude', from: 1, writerEnd: 30, end: 30,
    quota: { unifiedStatus: 'rejected', unifiedStatusSeenAt: 1793620800000, unifiedStatusWindows: ['5h'] } },
  { name: 'a refusal with a reset beside a reading with room', entry: 'claude', from: 6, writerEnd: 12, end: 12,
    quota: { unified5h: 0.5, unified5hReset: 1793621520000, unified5hSeenAt: 1793620800000, unifiedStatus: 'rejected', unifiedStatusSeenAt: 1793621100000, unifiedStatusWindows: ['5h'], sessionWindowStated: true, weeklyWindowStated: false } },
  { name: 'a weekly refusal past a spent reading', entry: 'claude', from: 201.6, writerEnd: 1747.2, end: 1747.2,
    quota: { unified7d: 0.99, unified7dReset: 1793725632000, unified7dSeenAt: 1793620800000, unifiedStatus: 'rejected', unifiedStatusSeenAt: 1793630880000, unifiedStatusWindows: ['7d'], sessionWindowStated: false, weeklyWindowStated: true } },
  { name: 'a family reading at its cap', entry: 'fable', from: 33.6, writerEnd: 1344, end: 1344,
    quota: { unified7dFable: 0.99, unified7dFableReset: 1793701440000, unified7dFableSeenAt: 1793620800000 } },
  { name: 'a Codex session reading with no reset', entry: 'codex', from: 1, writerEnd: null, end: 330,
    quota: { unified5h: 0.99, unified5hSeenAt: 1793620800000, sessionWindowStated: true } },
  { name: 'a Codex week redeemed', entry: 'codex', from: 201.6, writerEnd: 8064, end: 8064,
    quota: { unified7d: 0.99, unified7dReset: 1794104640000, unified7dSeenAt: 1793620800000, sessionWindowStated: false } },
];
