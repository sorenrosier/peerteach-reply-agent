# PeerTeach Reply Agent

An AI agent that reads cold email replies from school administrators, understands the full conversation, and drafts responses for human approval before anything is sent. When a prospect wants to schedule a meeting, it checks real calendar availability and can book directly into Calendly.

**Nothing sends without a human clicking "Send" in Slack first.**

---

## What it does

1. A prospect replies to a cold email in Instantly
2. Instantly fires a webhook to this system
3. The agent fetches the full email thread, reads all context, and decides what to do
4. For scheduling: checks real Calendly availability, proposes two specific times (or books directly if the prospect confirmed a time)
5. A draft reply is posted to Slack with **Send / Edit & Send / Skip** buttons
6. A human reviews and clicks Send — only then does the reply go out

---

## How the agent thinks

The agent uses Claude (claude-sonnet-4-6) with tool use. It reads the full email thread and can call:

- **`get_available_times`** — hits Calendly to fetch open slots for any date range
- **`book_meeting`** — creates a Calendly booking when the prospect confirms a time
- **`no_reply`** — signals no response is needed (OOO, "Thanks!", post-booking acknowledgments)
- **`hard_no`** — signals the prospect asked to unsubscribe
- **`escalate`** — signals a human needs to handle it (referrals with direct emails, legal language, etc.)
- **`web_search`** — server-side (Anthropic-hosted) fallback the agent uses only when it genuinely cannot place a school/district's location for timezone purposes. Rare by design.

The agent reasons dynamically. If a prospect says "2 weeks from now," it fetches availability for that window. If they confirm a specific time, it books it. It handles multi-turn conversations by reading the entire thread on every reply, and it never repeats information already covered earlier in the thread.

**Time references are natural.** Instead of "Monday, June 9 at 1:00 PM CDT," the agent says "tomorrow at 1:00 PM CDT" or "this Thursday at 2:00 PM CDT." The relative day is computed in code in the prospect's timezone, so it is always exact.

**Colleagues are added automatically.** When a prospect CCs other people or says colleagues will attend, the system adds everyone else on the latest email (to/cc/from, minus your own account and the primary invitee) to the Calendly booking as guests (`event_guests`). This is done in code, not by the model — no judgment, no need for the agent to ask for emails.

---

## Routing logic

| What the prospect said | What happens |
|---|---|
| "Yes, happy to chat" / "When are you free?" | Fetch real slots, draft reply with 2 specific times, post to Slack for approval |
| "Thursday at 2pm works for me" | Check if available, book it, draft confirmation, post to Slack for approval |
| "Thanks!" after booking | No reply sent — conversation is done |
| "Not interested" / "Too busy this year" | Draft a warm farewell, post to Slack for approval |
| "Remove me" / "Unsubscribe" | Slack notification — no reply drafted |
| OOO auto-reply | Ignored silently |
| Wrong person | Draft asking who handles curriculum, post to Slack for approval |
| Referred to someone (name only) | Draft asking for their email, post to Slack for approval |
| Referred with direct email given | Escalate to Slack — human makes the intro |
| Angry / legal / too complex | Escalate to Slack — human handles it |

---

## Prerequisites

You need accounts on all of these (all have free tiers):

- [Instantly.ai](https://instantly.ai) — your cold email platform
- [Anthropic](https://console.anthropic.com) — Claude API
- [Slack](https://slack.com) — where approvals happen
- [Calendly](https://calendly.com) — calendar and booking
- [Vercel](https://vercel.com) — hosting (free hobby tier works)
- [Node.js](https://nodejs.org) 18+ and npm — for local development
- [Git](https://git-scm.com) — for version control

### Costs

Most of these run on flat subscriptions you likely already pay (Instantly, Calendly) or free tiers (Slack, Vercel hobby, GitHub). The only **per-use** cost is the **Anthropic API** — roughly a cent per reply processed. The optional `web_search` fallback adds about a cent per search on top, but it only fires when the agent genuinely can't place a location, so it's rare. Adding a `State` variable to your leads (see Troubleshooting → timezone) keeps web search from being needed at all.

---

## Setup — step by step

> **Running your own independent copy?** Fork this repo to your own GitHub, then in the Vercel dashboard choose **Add New → Project → Import** and select your fork. Add the environment variables below under Settings → Environment Variables, redeploy, and point the Slack interactivity URL and Instantly webhook URL at your new `*.vercel.app` domain (Steps 8 and 9). Everything runs on your own accounts and keys — no shared infrastructure.

### Step 1: Clone and install

```bash
git clone https://github.com/LohithD/peerteach-reply-agent.git
cd peerteach-reply-agent
npm install
```

### Step 2: Create your `.env` file

```bash
cp .env.example .env
```

Open `.env` and fill in each value. Instructions for each key are below.

---

### Step 3: Instantly API key

1. Go to [app.instantly.ai](https://app.instantly.ai) → Settings → Integrations → API
2. Click **Generate API Key**
3. Copy it into `.env` as `INSTANTLY_API_KEY`

---

### Step 4: Anthropic API key

1. Go to [console.anthropic.com](https://console.anthropic.com)
2. Click **API Keys** → **Create Key**
3. Copy it into `.env` as `ANTHROPIC_API_KEY`

---

### Step 5: Slack app setup

You need to create a Slack app that can post messages and receive button clicks.

**Create the app:**
1. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From scratch**
2. Name it (e.g. "PeerTeach Agent") and pick your workspace

**Add permissions:**
1. In the left sidebar → **OAuth & Permissions**
2. Under **Bot Token Scopes**, click **Add an OAuth Scope** and add: `chat:write`
3. Scroll up and click **Install to Workspace** → Allow
4. Copy the **Bot User OAuth Token** (starts with `xoxb-`) → paste as `SLACK_BOT_TOKEN`

**Get the signing secret:**
1. In the left sidebar → **Basic Information**
2. Under **App Credentials**, copy **Signing Secret** → paste as `SLACK_SIGNING_SECRET`

**Get the channel ID:**
1. In Slack, right-click the channel where you want notifications → **View channel details**
2. Scroll to the bottom — you'll see the Channel ID (e.g. `C0123456789`) → paste as `SLACK_CHANNEL_ID`
3. Invite the bot to that channel: type `/invite @PeerTeach Agent` in the channel

**Interactivity (for the Send/Skip buttons):**

You'll set this up after deploying to Vercel (Step 8).

---

### Step 6: Calendly setup

**Get your API key:**
1. Go to [calendly.com/integrations/api_webhooks](https://calendly.com/integrations/api_webhooks)
2. Click **Generate New Token** — copy it as `CALENDLY_API_KEY`

**Get your event type URI:**

This is the specific meeting type prospects will be booked into (e.g. your 30-min intro call).

1. Deploy to Vercel first (Step 7)
2. After deploying, visit: `https://your-deployment.vercel.app/api/test-autobook`
3. It will return a list of your event types with their URIs
4. Copy the URI for the right event type (e.g. `https://api.calendly.com/event_types/XXXXXXXX`)
5. Paste it as `CALENDLY_EVENT_TYPE_URI`

**Get your Zoom link:**

1. Open the Calendly event type you're using
2. In the **Location** settings, copy the Zoom URL (e.g. `https://us06web.zoom.us/j/...`)
3. Paste it as `CALENDLY_LOCATION_URL`

---

### Step 7: Deploy to Vercel

**Install Vercel CLI:**
```bash
npm install -g vercel
```

**Deploy:**
```bash
vercel
```

Follow the prompts. When asked about settings, the defaults work. This creates your deployment URL (e.g. `https://peerteach-reply-agent.vercel.app`).

**Add environment variables:**

In the Vercel dashboard → your project → **Settings** → **Environment Variables**, add all keys from your `.env` file. Or use the CLI:

```bash
vercel env add INSTANTLY_API_KEY production
vercel env add ANTHROPIC_API_KEY production
vercel env add SLACK_BOT_TOKEN production
vercel env add SLACK_SIGNING_SECRET production
vercel env add SLACK_CHANNEL_ID production
vercel env add CALENDLY_API_KEY production
vercel env add CALENDLY_EVENT_TYPE_URI production
vercel env add CALENDLY_LOCATION_URL production
```

**Redeploy after adding env vars:**
```bash
vercel --prod
```

---

### Step 8: Configure Slack interactivity

Now that you have a deployment URL, go back to your Slack app:

1. [api.slack.com/apps](https://api.slack.com/apps) → your app → **Interactivity & Shortcuts**
2. Toggle **Interactivity** on
3. Set **Request URL** to: `https://your-deployment.vercel.app/api/slack-action`
4. Save

---

### Step 9: Configure Instantly webhook

1. In Instantly → **Settings** → **Integrations** → **Webhooks**
2. Click **Add Webhook**
3. Set the URL to: `https://your-deployment.vercel.app/api/webhook`
4. Select event: `reply_received`
5. Save

---

### Step 10: Test it

**Verify Calendly is working:**
```
GET https://your-deployment.vercel.app/api/test-autobook
```
Open that URL in your browser. If it returns `"ok": true` with a booking object, Calendly is fully wired up. You'll see a test appointment in your Calendly — safe to delete.

**Send a test webhook:**
```bash
curl -X POST https://your-deployment.vercel.app/api/webhook \
  -H "Content-Type: application/json" \
  -d '{
    "event_type": "reply_received",
    "email_id": "test-123",
    "lead_email": "test@school.edu",
    "email_account": "katie@peerteach.com",
    "campaign_id": "test",
    "campaign_name": "Test Campaign",
    "reply_subject": "Re: PeerTeach",
    "reply_text": "Yes happy to chat! When are you free?",
    "email_text": "Hi, I wanted to share PeerTeach with you...",
    "unibox_url": "https://app.instantly.ai/app/inbox",
    "firstName": "Jane",
    "lastName": "Smith",
    "Role": "Principal",
    "School": "Lincoln Elementary, Brooklyn NY"
  }'
```

You should see a Slack notification within ~10 seconds with a draft reply and real Calendly time slots.

---

## Pausing and unpausing

To pause the system (all webhooks silently ignored, no errors):

```bash
vercel env add PAUSED production  # enter "true" when prompted
vercel --prod
```

To unpause:

```bash
vercel env rm PAUSED production --yes
vercel --prod
```

---

## Running tests locally

Tests use real Claude API calls but mock Calendly — no bookings created:

```bash
npx ts-node scripts/testScenarios.ts
```

Results are written to `scripts/test-results.md`. Covers 26 scenarios including scheduling, booking, soft no, wrong person, referrals, timezones, CC'd colleagues, and multi-turn conversations.

Two offline tests run the deterministic logic with no API calls:

```bash
npx ts-node scripts/verifyNaturalTime.ts   # today/tomorrow/this Thursday, timezone boundaries, no-DST Arizona
npx ts-node scripts/verifyGuests.ts        # auto-adding CC'd colleagues as Calendly guests
```

---

## Checking logs

Vercel keeps logs for 1 hour on the free plan.

1. Go to [vercel.com](https://vercel.com) → your project → **Logs**
2. Click **Reset Filters** if nothing shows
3. Look for lines like `[agent]`, `[router]`, `[calendly]` to trace what happened

Every webhook invocation logs:
- What the agent decided
- Which tools it called and with what parameters
- How many Calendly slots were found
- Whether a booking was created

---

## Modifying the agent behavior

All agent behavior is controlled in `src/agent.ts`:

- **System prompt** — in `buildSystemPrompt()`. Edit here to change tone, voice rules, what to do in specific situations, product knowledge.
- **Tool definitions** — the `TOOLS` array. Add new tools here if you want the agent to do new things (e.g. update a CRM, send a follow-up sequence).
- **Sender identity** — in `getSenderIdentity()`. Add new senders by checking `email_account`.
- **Max iterations** — `MAX_ITERATIONS = 8`. This is how many back-and-forth Claude API calls can happen per webhook. 8 covers the most complex flows (e.g. two separate availability lookups for "Tuesday or Thursday afternoon," plus a booking, plus the draft).

## Usage health on Close leads

A nightly job (`GET /api/sync-usage-health`, Vercel Cron at 12:30 UTC) reads per-teacher usage from the Sales Ops app and writes each school's health onto its Close lead, so the team can see which schools are thriving. Code: `src/usageHealth.ts` (reading, writing, Slack), `src/usageHealthRules.ts` (the rules, no I/O) and `src/healthDigestRules.ts` (the Monday digest, no I/O).

- **Labels** (`PT Health`): *On track* = some teacher ran 3+ sessions in the recent window; *Light* = sessions, but no teacher with 3; *Stalled* = none in the window, 3+ earlier this school year; *Silent* = none in the window, fewer than 3 this year. The window is the last 28 days, stretched back 7 days for each holiday week it touches (Thanksgiving, Dec 25, Jan 1). The school year starts August 1.
- **Fields written** (text lead fields, created on the first live run): `PT Health`, `PT Sessions (28d)`, `PT Active Teachers (28d)`, `PT Teachers Ever`, `PT Last Session`, `PT Health Updated`, and on district leads only `PT Schools Health` (e.g. `6 schools: 3 on track, 2 light, 1 stalled`).
- **Matching**: by `School NCES`, ignoring leading zeros. When several leads share an ID, the named lead wins (oldest first) and the others are never written. A school with no lead is reported, never created. Leads with no usage this year are left alone.
- **Safety**: dry run unless `USAGE_HEALTH_MODE=live` (`?dry_run=1` forces a dry run for one call). A dry run logs what it would write (counts, duplicates, roll-ups) to the function logs and posts nothing of its own. If the feed's newest usage is more than 4 days old, nothing is written and Slack gets a warning. A lead is only updated when a value changes.
- **Quiet times**: holiday weeks (Thanksgiving, Dec 25, Jan 1) don't count towards a stale feed, and from June 15 to August 20 the job does nothing, so spring's labels stay on the leads.
- **Weekly digest** (Mondays, Pacific, in dry run and live; none in a holiday week): one message naming schools and saying why each is listed.
  - *Stopped*: Stalled schools. *Slowing down*: sessions in the window, 8+ sessions before it over 3+ school weeks, and a recent pace under half the usual one (On track schools can be here). A school week is a Monday week, holiday weeks left out; usual pace = sessions before the window / school weeks from the first session to the day before the window; recent pace = sessions in the window / school weeks in it.
  - *Going well*: the 3 busiest schools in the window (not counting slowing ones), new schools (first session inside the window, 2+ sessions), and the On track count. *Never got going*: Silent schools, names only.
  - Each Stopped / Slowing line links to the Close lead and shows the stage of the active deal on the lead, else on its district lead (most recently updated wins); deals at a Pilot or Awaiting Budget stage are listed first, then other deals, then by sessions this year. 10 lines per section at most. Schools with 5+ sessions in the window and no Close lead get a "Not in Close yet" line. Nothing is posted when every section is empty.
  - `?digest=1` posts the digest on any day (holiday weeks too), for checking it by hand; add `?dry_run=1` to write nothing to Close. To see it from saved data with no network: `npx ts-node scripts/previewDigest.ts fixture.json` (the file format is at the top of the script).
- **Where it posts**: the digest goes to `USAGE_HEALTH_SLACK_CHANNEL` if set (invite the bot to it); errors, stale-feed warnings and a failed digest always go to the main channel. If the bot can't post to the health channel, the message goes to the main one.
- **Env**: `CLOSE_API_KEY`, `PEERTEACH_USAGE_SECRET`, `USAGE_HEALTH_MODE`, and optionally `SALES_OPS_HEALTH_URL` (or `SALES_OPS_BASE_URL` for the app's address alone) and `HEALTH_EXCLUDED_TEACHER_IDS` (comma-separated teacher IDs to leave out; `peerteach.org` and `leanlabeducation.org` emails are always left out).

Check the rules offline (no API calls):

```bash
npx ts-node scripts/checkUsageHealth.ts
```

## Check-in emails to teachers who stopped

On Tuesday, Wednesday and Thursday mornings (`GET /api/send-lapse-nudges`, Vercel Cron at 16:00 UTC) a job asks the Sales Ops app which teachers built the habit and then stopped, and posts one Slack card per teacher with a short check-in email from Katie. A person clicks **Approve & send**, **Edit**, **Skip** or **Never nudge this teacher**. Nothing is ever sent without a click. Code: `src/lapseNudges.ts` (the job), `src/lapseNudgeActions.ts` (the button clicks) `src/lapseNudgeRules.ts` (the rules, the two fallback templates and the cards, no I/O), `src/checkinDraftRules.ts` (the prompt, the checks on what the model writes, the fallback; no I/O) and `src/checkinModel.ts` (the one Anthropic call).

- **Lapsed**: 3+ sessions this school year and none in the last 21 days, stretched by 7 days for each holiday week those days touch (the same holiday weeks as the usage health job).
- **Never nudged**: opted-out teachers, `peerteach.org` / `leanlabeducation.org` emails and `HEALTH_EXCLUDED_TEACHER_IDS`, a missing or broken email, a school with no Close lead (matched by `School NCES` like the health job), and a school with no active opportunity on its lead or its district's lead.
- **Not annoying**: a first email, and a second one 21 days later only if the teacher hasn't replied; never more than 2 sent per teacher per semester; at most 2 new cards per school per week (longest lapsed first); a teacher someone has emailed, or who has emailed us, in the last 14 days waits; a skipped card is not drafted again for that lapse; an unanswered card is not re-posted for 14 days.
- **Quiet times**: only Tuesday to Thursday (Pacific), never in a holiday week or the week after one, never from June 15 to August 20, and not at all when the usage feed is stale (one warning in the main channel).
- **Modes** (`LAPSE_NUDGE_MODE`): unset or `preview` posts cards with no Approve button (nothing can be sent); `draft` makes Approve save a draft in Katie's Close mailbox for her to send; `live` makes Approve send through Close. `?dry_run=1` works out who would get a card and logs it, on any weekday, posting and recording nothing.
- **What is read before drafting** (only for teachers who pass every rule above, so a quiet run calls neither Close nor Anthropic): from the usage health feed (`/api/public/peerteach/health`, the same fetch as the health job, window = since the lapse cut-off), who else at the school ran sessions; from Close, for the school lead and its district lead(s): every opportunity in any status (label, status type, note, last change), lead notes from the last 12 months (each trimmed to ~1,500 characters), emails and meetings from the last 60 days (subject, direction, from/to, date, first ~600 characters), and whether any email went to or came from the teacher in the last 12 months. Each lead is read once per run, and up to 4 teachers are read and drafted at a time; cards are still posted and logged one by one, longest lapsed first, and new teachers stop starting after 60s (the rest wait for the next run). At most ~12,000 characters of Close context go to the model, the oldest items dropped first. `scripts/previewCheckinPrompt.ts` prints the exact prompt for a JSON fixture.
- **Three outcomes**, decided before any email is written:
  - **Whole school went quiet**: no teacher at a school with 2+ PeerTeach teachers this year has run a session since the lapse cut-off. No teacher emails for that school: one card for the school (header "Whole school went quiet: <School>", the lapsed teachers, what Close says, and a suggested next step for Katie: talk to the school's champion), with only a Skip button. Each of those teachers gets a `skipped` row (actor `job`, note `school_stopped`), so no individual card this lapse; the card is posted once per school per lapse (a `school_stopped` row since the school's last session means it was). A one-teacher school goes to the model instead (a school stop and a teacher stop look the same there).
  - **Pilot ended / known reason** (decided by the model from Close): the pilot or contract ended or the school did not adopt, or Close explains this teacher's stop (leave, moved, left teaching, already discussed). No email and no card: a `skipped` row with the note `pilot_ended: <reason>` or `known_reason: <reason>`.
  - **Check in**: the model writes the email. The card shows **What Close says** (2-3 lines from the model) above the email, under the existing *Why* line.
  The run summary in the health channel gets one "Not drafted: <teacher> (<school>), <reason>" line per teacher or school left out this way.
  In `preview` mode none of this is decided: these outcomes are recorded as `previewed` rows with the note `v2:<situation>:<reason>` (e.g. `v2:pilot_ended:...`, `v2:school_stopped:...`), shown in the summary and on the school card, and decided again for real once the mode is `draft` or `live`.
- **Voice** (Soren's own example, 2026-11-29, is in the prompt as the style example): from Katie, warm and natural, 60-110 words for a first check-in (40-70 for the second): they were on a roll, quiet since a fuzzy time ("early/mid/late September", computed in code), an understanding line, what got in the way, a couple of hacks for quicker sessions that keep the learning benefits, a 20 minute chat this week, reply with a time, no links. Never counts or dates, no em or en dashes, at most one exclamation mark, at most one specific detail from Close, never money, contracts, renewals, POs, pilots, colleagues' names, administrators or anything that shows internal notes. These are checked in code (`emailProblems`): a failed draft is retried once with the problems listed.
- **Fallback**: if the draft still fails, the API errors, or Close can't be read, the card carries the template (the first is Soren's example with the class and fuzzy time filled in; the second floats it back up with the same offer) and is marked ("Template draft: the AI draft failed checks" / "could not be made"), with a plain summary of Close (latest opportunity, latest note) as its context lines.
- **Model**: `claude-opus-5-5` (the teacher reply agent's model), effort `low`, no temperature (this model rejects it), 20s timeout, strict JSON out. **Close notes, emails and opportunity notes are sent to Anthropic** for drafting, as the reply agent already does with email threads. A dry run reads no context and calls no model.
- **Memory**: the nudge log in the Sales Ops app (`previewed`, `drafted`, `sent`, `skipped`, `held_out`, `opted_out`, `failed` rows) is the only state. `drafted` means a card is waiting for a click; a Close draft is recorded as `sent` with the note `close draft`. New `previewed` rows carry the note `v2` (`PREVIEW_VERSION`) or `v2:<situation>:<reason>`, and only such a row stops a teacher being previewed again (a row with no note, written before notes existed, does not), so the v1 template previews don't hold back the new drafts. If drafting changes again, bump `PREVIEW_VERSION` to preview once more.
- **Learning from Katie's edits**: a `drafted` row carries the email as drafted (`subject`, `body`), and a `sent` row carries the email as sent plus `edited` (true when someone saved an edit on the card; the card's buttons carry `e: 1` after an edit). Comparing the two shows what was changed. After **Skip**, the card offers optional reasons (Wrong teacher to email, Bad timing, Draft needs work, Other reason); a click records a second `skipped` row with the note `reason:<key>` and removes them. These rows change no decision. Nothing reviews them automatically: every so often, read them and propose changes to the drafting rules.
- **Holdout**: up to and on `NUDGE_HOLDOUT_UNTIL`, teachers whose ID hashes odd get no card and one `held_out` row per lapse, so there is a comparison group.
- **Close**: read-only, except the email created when a person approves (`POST activity/email/` from the Close user whose email is `NUDGE_SENDER_EMAIL`). If Close refuses, the card says so and stays clickable. In `live` mode Approve only sends on a weekday between 7am and 6pm in the teacher's time zone (from their state, else the state their NCES school ID starts with, else Pacific); outside that the clicker is told and the card stays as it is. An edit saved after a card was dealt with is not applied (the bot reads the card first, which needs the channel's history scope). Before creating the email, Close is asked whether one to or from the teacher has appeared on the lead since the card was posted, so a second click sends nothing.
- **Where it posts**: cards and the one-line summary go to `USAGE_HEALTH_SLACK_CHANNEL` (the main channel if unset or unreachable); errors and the stale-feed warning go to the main channel.
- **Env**: `CLOSE_API_KEY`, `PEERTEACH_USAGE_SECRET`, `ANTHROPIC_API_KEY` (without it every card is a template draft), `LAPSE_NUDGE_MODE`, and optionally `NUDGE_SENDER_EMAIL` (default `katie@peerteach.org`), `NUDGE_SENDER_NAME` (default `Katie`), `NUDGE_HOLDOUT_UNTIL` (YYYY-MM-DD) and `SALES_OPS_BASE_URL`.

Check the rules, whole runs and button clicks offline (no API calls):

```bash
npx ts-node scripts/checkLapseNudges.ts
npx ts-node scripts/previewCheckinPrompt.ts scripts/fixtures/checkinPrompt.example.json   # print a prompt
```

`NUDGE_CALENDAR_URL` is no longer used: the emails ask for a reply with a time instead of a link.

---

## File structure

```
api/
  webhook.ts          Entry point — receives Instantly webhooks
  slack-action.ts     Handles Slack button clicks (Send/Edit/Skip)
  test-autobook.ts    Test endpoint for Calendly integration

src/
  agent.ts            The AI agent — Claude tool-use loop, system prompt, tools
  calendly.ts         Calendly API client (get slots, book meetings, list event types)
  instantly.ts        Instantly API client (reply to email, fetch thread, mark leads)
  slack.ts            Slack Block Kit notifications and interactive messages
  router.ts           Routes agent results to the right Slack notification
  env.ts              Environment variable validation
  types.ts            TypeScript types shared across the codebase

scripts/
  testScenarios.ts        26-scenario test suite (mocked Calendly, real Claude)
  verifyNaturalTime.ts    Offline test for natural time phrasing (no API calls)
  verifyGuests.ts         Offline test for auto-adding CC'd colleagues as guests
  test-results.md         Output from the last test run
```

---

## Environment variables reference

| Variable | Required | Where to get it |
|---|---|---|
| `INSTANTLY_API_KEY` | Yes | Instantly → Settings → Integrations → API |
| `ANTHROPIC_API_KEY` | Yes | console.anthropic.com → API Keys |
| `SLACK_BOT_TOKEN` | Yes | api.slack.com → your app → OAuth & Permissions |
| `SLACK_SIGNING_SECRET` | Yes | api.slack.com → your app → Basic Information |
| `SLACK_CHANNEL_ID` | Yes | Right-click channel in Slack → View channel details |
| `CALENDLY_API_KEY` | Yes | calendly.com/integrations/api_webhooks |
| `CALENDLY_EVENT_TYPE_URI` | Yes | Visit `/api/test-autobook` after deploying |
| `CALENDLY_LOCATION_URL` | Yes | Your Calendly event type → Location → copy Zoom URL |
| `SLACK_WEBHOOK_URL` | No | Fallback if Bot Token fails. Slack app → Incoming Webhooks |
| `WEBHOOK_SECRET` | No | Any string. If set, Instantly must send it as `x-webhook-secret` header |
| `PAUSED` | No | Set to `true` to stop all processing without taking down the deployment |

---

## How the Slack approval flow works

When a draft is ready, you'll see a message in Slack like this:

```
📝 Draft reply — needs approval
Jane Smith — Principal @ Lincoln Elementary
jane@school.edu · Campaign: Spring 2026 Outreach

Draft reply (from katie@peerteach.com):
> Hi Jane,
> Next week works great! Here are a couple of options:
> - Monday, June 8 at 1:00 PM CDT
> - Tuesday, June 9 at 1:00 PM CDT
> Do either of those work for you?
> -Katie.

Their reply:
> "Sure, happy to chat. Can we do next week?"

[✅ Send Reply]  [✏️ Edit & Send]  [❌ Skip]  [Open in Unibox]
```

- **Send Reply** — sends exactly as drafted via Instantly
- **Edit & Send** — opens Unibox so you can edit manually before sending
- **Skip** — dismisses without sending anything

---

## Troubleshooting

**Nothing appears in Slack after a reply comes in:**
- Check Vercel Logs immediately (they expire in 1 hour)
- Verify the webhook URL in Instantly matches your deployment URL
- Make sure `PAUSED` is not set to `true`

**"Send Reply" button does nothing / spins:**
- Check the Interactivity URL in your Slack app settings
- Make sure it points to `/api/slack-action` on your current deployment URL
- Check Vercel Logs for `[slack-action]` errors

**Calendly booking fails:**
- Visit `/api/test-autobook` in your browser to diagnose
- Verify `CALENDLY_EVENT_TYPE_URI` matches an active event type
- Verify `CALENDLY_LOCATION_URL` matches the location configured on that event type

**Agent proposes wrong timezone:**
- For best accuracy, add a `State` custom variable to your Instantly leads (e.g. "Texas"). The agent treats it as the source of truth for timezone — deterministic, no guessing.
- If no `State` is present, the agent infers timezone from the school/district name. Make sure those names include enough location detail to be placed.
- As a last resort, the agent will use the `web_search` tool to look up an ambiguous location. This is rare and incurs a small per-search cost (see note below).

**Draft is too long or sounds off:**
- Edit the system prompt in `src/agent.ts` → `buildSystemPrompt()`
- Re-run `npx ts-node scripts/testScenarios.ts` to verify changes before deploying
