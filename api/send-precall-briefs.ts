import type { VercelRequest, VercelResponse } from '@vercel/node';
import { runPrecallBriefs } from '../src/precallBriefs';

// GET /api/send-precall-briefs, run every 15 minutes on weekdays by Vercel Cron: briefs for Katie
// before her meetings with teachers (see src/precallBriefs.ts). ?email=<teacher> previews one
// teacher's next (or latest) meeting by hand. Vercel signs cron requests with a bearer token
// matching CRON_SECRET; anything else is rejected.
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const auth = (req.headers['authorization'] || '').toString();
    if (auth !== `Bearer ${cronSecret}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
  }
  if (!process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON) {
    res.status(200).json({ ok: true, skipped: 'calendar access not set' });
    return;
  }
  try {
    const email = typeof req.query.email === 'string' ? req.query.email : undefined;
    const result = await runPrecallBriefs(email ? { onlyEmail: email } : {});
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[send-precall-briefs] failed:', msg);
    res.status(500).json({ ok: false, error: msg });
  }
}
