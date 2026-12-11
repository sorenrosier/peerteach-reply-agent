import { closeErrorText } from './closeCrm';
import { NudgeRecord, recordNudge } from './lapseNudges';
import { CardData, openCardData, resumedBlocks } from './lapseNudgeRules';
import { ChannelMessage, listChannelMessages, updateMessage } from './slack';
import { env, envOptional } from './env';
import { fetchUsage, teachersOf } from './usageHealth';
import { addDays, isDate, normNces, schoolYearStart } from './usageHealthRules';

// Nightly, after the usage health sync (Katie, 2026-12-10): an open check-in card whose teacher has
// run any session since the card's lapse began (however small) turns into "Back in action", and
// the nudge log records it as skipped, so nobody approves an email to a teacher who started again.
// Approve checks the same thing at the moment of sending (src/lapseNudgeActions.ts); this keeps
// the channel from filling with cards that no longer need anyone.

export const REFRESH_DAYS = 30; // cards posted in the last 30 days are looked at

export interface CardRefreshDeps {
  messages(oldestTs: string): Promise<ChannelMessage[]>;
  fetchHealth(q: { since: string; from: string; to: string; minPairs: number }): Promise<unknown>;
  updateCard(ts: string, text: string, blocks: any[]): Promise<void>;
  recordNudge(row: NudgeRecord): Promise<void>;
}

export interface CardRefreshResult { open: number; resumed: number; failed: number }

const channel = () => envOptional('USAGE_HEALTH_SLACK_CHANNEL') || env('SLACK_CHANNEL_ID');
const realDeps: CardRefreshDeps = {
  messages: (oldest) => listChannelMessages(channel(), oldest),
  fetchHealth: fetchUsage,
  updateCard: (ts, text, blocks) => updateMessage(channel(), ts, text, blocks),
  recordNudge,
};

// The open cards whose teacher ran a session after the card's last-session date: ts, data, date.
export function resumedCards(open: Array<{ ts: string; d: CardData }>, feedRows: any[]): Array<{ ts: string; d: CardData; last: string }> {
  const last = new Map<string, string>();
  for (const r of feedRows) {
    if (!r || !isDate(r.last_session_date)) continue;
    const k = `${String(r.teacher_id)}|${normNces(r.nces_school_id)}`;
    const d = String(r.last_session_date).slice(0, 10);
    if (d > (last.get(k) ?? '')) last.set(k, d);
  }
  return open.flatMap(({ ts, d }) => {
    const l = last.get(`${d.t}|${normNces(d.s)}`) ?? '';
    return l > d.l ? [{ ts, d, last: l }] : [];
  });
}

// Never throws. `dryRun` finds and logs, and changes nothing.
export async function refreshCheckinCards(today: string, opts: { dryRun?: boolean } = {}, deps: CardRefreshDeps = realDeps): Promise<CardRefreshResult & { error?: string }> {
  const result: CardRefreshResult & { error?: string } = { open: 0, resumed: 0, failed: 0 };
  try {
    const oldest = String(Math.floor(Date.parse(`${addDays(today, -REFRESH_DAYS)}T00:00:00Z`) / 1000));
    const open = (await deps.messages(oldest)).flatMap((m) => { const d = openCardData(m.blocks); return d ? [{ ts: m.ts, d }] : []; });
    result.open = open.length;
    if (!open.length) return result;
    const from = open.map((c) => c.d.l).sort()[0];
    const rows = teachersOf(await deps.fetchHealth({ since: schoolYearStart(today), from: addDays(from, 1), to: today, minPairs: 0 })) as any[];
    for (const c of resumedCards(open, rows)) {
      console.log(`[checkinCards] teacher ${c.d.t}: session on ${c.last}, card ${c.ts} is back in action${opts.dryRun ? ' (dry run)' : ''}`);
      if (opts.dryRun) { result.resumed++; continue; }
      try {
        await deps.recordNudge({ teacher_id: c.d.t, nces_school_id: c.d.s, kind: c.d.k, action: 'skipped', lapse_started_on: c.d.l, slack_ts: c.ts, actor: 'job', note: `resumed:${c.last}` });
        await deps.updateCard(c.ts, 'Back in action', resumedBlocks(c.d, c.last));
        result.resumed++;
      } catch (err) {
        result.failed++;
        console.error(`[checkinCards] card ${c.ts} not updated:`, closeErrorText(err));
      }
    }
  } catch (err) {
    result.error = closeErrorText(err).slice(0, 300);
    console.error('[checkinCards] refresh failed:', result.error);
  }
  return result;
}
