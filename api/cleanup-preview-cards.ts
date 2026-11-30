import type { VercelRequest, VercelResponse } from '@vercel/node';
import { WebClient } from '@slack/web-api';

// ONE-OFF, to be removed after it has run (Soren asked 2026-11-29 to clear the usage-health
// channel of everything before the first live batch of teacher check-in cards).
//
// Deletes, in USAGE_HEALTH_SLACK_CHANNEL only, the bot's own messages posted before the live run
// at 2026-11-30 01:17:52 UTC:
// - the 33 preview cards recorded in the Sales Ops nudge log (31 teacher cards, 2 school cards);
// - any other message of this bot older than that moment (the preview runs' summary lines), if
//   the app can read the channel's history.
// Nothing at or after CUTOFF is ever touched, nor any message the bot did not post.
const CUTOFF = 1796001470; // seconds; the live run started at 1796001472
const OLDEST = 1795819900; // just before Friday's first preview card
const PREVIEW_CARDS = '1795819990.122299,1795819991.251459,1795819991.972839,1795819992.853369,1795819993.742099,1795819994.530719,1795819995.696069,1795819996.746969,1795819997.499259,1795819998.189569,1795819998.880689,1795819999.614729,1795820000.136259,1795820001.017839,1795820001.697459,1795820002.397569,1795820002.847039,1795820003.429519,1795820004.257869,1795820004.699199,1796001102.007939,1796001103.558729,1796001113.711779,1796001114.728139,1796001115.437189,1796001116.001719,1796001124.495999,1796001125.245529,1796001126.155639,1796001134.345429,1796001134.869769,1796001135.362029,1796001140.746669'.split(',');

const errorText = (err: unknown) => (err as any)?.data?.error || (err instanceof Error ? err.message : String(err));

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const auth = (req.headers['authorization'] || '').toString();
    if (auth !== `Bearer ${cronSecret}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
  }
  const channel = process.env.USAGE_HEALTH_SLACK_CHANNEL;
  const token = process.env.SLACK_BOT_TOKEN;
  if (!channel || !token) {
    res.status(200).json({ ok: false, error: 'USAGE_HEALTH_SLACK_CHANNEL or SLACK_BOT_TOKEN not set' });
    return;
  }
  const slack = new WebClient(token);
  const result = { deleted: 0, alreadyGone: 0, failed: [] as string[], history: 'not read', extraDeleted: 0 };
  const done = new Set<string>();

  const remove = async (ts: string) => {
    if (Number(ts) >= CUTOFF || done.has(ts)) return;
    done.add(ts);
    try {
      await slack.chat.delete({ channel, ts });
      result.deleted++;
    } catch (err) {
      if (errorText(err) === 'message_not_found') result.alreadyGone++;
      else result.failed.push(`${ts}: ${errorText(err)}`);
    }
  };

  for (const ts of PREVIEW_CARDS) await remove(ts);

  try {
    const me = await slack.auth.test();
    let cursor: string | undefined;
    const before = result.deleted;
    do {
      const page = await slack.conversations.history({ channel, oldest: String(OLDEST), latest: String(CUTOFF), inclusive: false, limit: 200, cursor });
      for (const m of page.messages ?? []) {
        const mine = (m.bot_id && m.bot_id === me.bot_id) || (m.user && m.user === me.user_id);
        if (mine && m.ts) await remove(m.ts);
      }
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
    result.history = 'read';
    result.extraDeleted = result.deleted - before;
  } catch (err) {
    result.history = `not readable: ${errorText(err)}`;
  }

  console.log(`[cleanup-preview-cards] ${JSON.stringify(result)}`);
  res.status(200).json({ ok: result.failed.length === 0, ...result });
}
