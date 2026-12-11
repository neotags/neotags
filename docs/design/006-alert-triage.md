# neotags — Design 006: Alert triage in the alert's Slack thread

Status: **step 1 built** (§11), step 2's alert bursts built (§11), the rest of steps 2 to 4 designed · Date: 2026-12-09

When an OpenObserve (O2) alert fires, the bot posts a first look in the alert's Slack thread within minutes and
replaces it with a full triage when the investigation ends. It groups related alerts deterministically, remembers
what it already reported, links every claim to a query an engineer can open, and records 👍/👎 for evals.
Read-only throughout (autonomy L0): no write tool reaches a triage run.

This design covers six pieces that the earlier plan split across separate documents: the alert entry (an event
inbox with one source), grouping, the two-phase run with helpers, the evidence ledger and its links, a first
memory (run records and `reported`), and ratings. Each section ends with what it adds to the code.

Not covered: actions on systems, root cause beyond the ranked hypotheses, alert sources other than O2, and
learned memory (lessons distilled from runs); §6 keeps the evidence that a later learning job needs.

## 1. Flow

```mermaid
flowchart LR
  O2[O2 posts the alert<br/>with metadata o2_alert] --> S[Slack]
  S -->|message_metadata_posted| IN[Inbox: AlertEvent]
  IN --> G[Grouper<br/>deterministic]
  G -->|member of an open group| M[One-line reply:<br/>grouped with &lt;primary&gt;]
  G -->|new primary| R{reported?<br/>same fingerprint}
  R -->|yes| Q[No post;<br/>counter on the old reply]
  R -->|no| P0[Phase 0: facts<br/>code, no model]
  P0 --> P1[Phase 1: first look<br/>one model call]
  P1 --> POST[Thread reply<br/>+ 👍/👎]
  P1 --> P2[Phase 2: lead + scouts<br/>+ reviewer]
  P2 --> UPD[Same reply, updated]
  UPD --> RR[(Run record)]
  POST --> RR
```

Latency targets: the first look in the thread at p50 ≤ 2 minutes and p95 ≤ 5 minutes after O2 posts the alert;
the full triage at p50 ≤ 10 minutes. A phase that misses its deadline degrades (§4), it never blocks the post.

## 2. Entry: alert events from O2's own Slack posts

O2 already posts the alert to its channel with the bot's Slack app (`slack_app` destination) and keeps one row
per firing: `alert_id`, `group_key`, `firing_started_at`, `channel_id`, `message_ts`, `refire_count`. Those are
exactly the keys this design needs, so the entry takes them from that post instead of from a separate webhook.

**O2 side (fork change).** Every message the `slack_app` destination posts or edits for an alert carries Slack
message metadata. A webhook (`http`) destination that posts to a Slack incoming webhook carries the same object in
its template (`"metadata": {...}` in the request body), from template variables O2 fills in:

```json
{"event_type": "o2_alert",
 "event_payload": {"v": 1, "org": "default", "alert_id": "<KSUID>", "alert_name": "[site]_Rule",
                   "group_key": "<O2 group key>", "group_labels": {"host": "…", "cluster": "…"},
                   "firing_started_at": 1796402451000000, "status": "firing|resolved|deleted|disabled",
                   "priority": 2, "refire_count": 0, "base_url": "https://o2.example.com"}}
```

**Slack app.** Scope `metadata.message:read`; events `message_metadata_posted` and `message_metadata_updated`;
`metadata_subscriptions: [{app_id: <the posting app>, event_type: o2_alert}]` (the public manifest says `"*"`, since
the posting app is whichever one O2 is configured with). The event carries `channel_id`, `message_ts` and the
payload, so the bot neither parses message text nor searches history. The bot's own posts carry a different event
type (`neotags_triage`), so it can never trigger itself.

**Inbox.** `src/inbox/` turns the event into an `AlertEvent` and dedupes it on
`(org, alert_id, group_key, firing_started_at, status)` with the existing `EventDedupe` (004). Only
`status: firing` with `refire_count: 0` starts work; `resolved` updates the run record and, while phase 2 is still
running, a "resolved at …" line in the reply; repeats of the same firing (`refire_count > 0`) only bump a counter.
Channels must be in `triage.channels`; others are ignored.

Why not the alternatives, today:

- **An O2 webhook destination** alone has no `message_ts`. O2 doesn't post a Slack-app alert when it evaluates:
  it queues a `slack_outbound` event that the leader posts later, and only then stores the message's channel and
  ts, which no API returns. The webhook body is only the destination's rendered template: one POST per firing
  group, again at each repeat after the silence, and on recovery only with `notify_on_recovery`. Before the fork
  change its variables carried no alert id, group key or firing start (`{alert_start_time}` is the evaluated
  window's start, `{episode_id}` exists only with `notify_on_recovery`).
- **O2's own auto-investigate** (`auto_investigate` on the destination, the `sre-rca` agent type) renders O2's
  verdict in the thread and owns the gating. A first look that is later updated, deterministic grouping across
  alerts, the bot's memory and its ratings would then live half in O2 and half in the bot.

**When another system posts the alerts** (an incident system that O2 hands notifications to, an incoming webhook
of an O2 http destination), its posts carry no metadata, and only O2 stays under our control. Those posts are
triaged from their text (§11, "Text alerts"), with an approximate identity, as long as they link to the alert's
O2. A posting system that copies the `o2_alert` object onto its posts (O2's webhook variable
`{alert_slack_metadata}` renders it) makes them exact again. Other tools' alerts (no O2 link) are not triaged.

Prerequisite: the production bot holds the app's Socket Mode connection (one app, one connection), and alert
channels invite the bot.

Adds: `src/inbox/` (event types, Slack metadata source, dedupe), `src/entries/slack.ts` (the two metadata events,
`reaction_added`, `reaction_removed`), config `triage.channels`, manifest changes.

## 3. Grouping, in code

Two levels, both deterministic; the model never decides membership.

**Same firing.** The O2 identity `(org, alert_id, group_key, firing_started_at)`. O2 threads its own repeats of
one firing; the bot keeps one session per firing.

**Incident group.** Different alerts that share an identity and start close together join one group:

1. Identity labels come from `group_labels` in this order: `host`, `cluster` (or `k8s_cluster_name`), `dc` plus
   `service`. Two alerts match when they share the first label both have.
2. Onset within `triage.groupWindowSec` (default 900) of the group's first onset.
3. Explicit parent rules in configuration take precedence, for causes that fan out across identities, for example
   "`MetricsPipelineStale` on cluster X is the parent of any `*Stale` or `*NoData` alert on cluster X".
4. The earliest onset is the primary; ties break on `alert_id`. A group stays open while any member is firing and
   for `groupWindowSec` after the last member resolves.

Groups live in Redis (one hash per open group, an index per identity label, TTL), with every join and close
appended to the primary's run record, so a group can be rebuilt and audited.

**What is posted.** The primary's thread gets the triage. A member's thread gets one deterministic line, with no
model call: "Grouped with `<primary alert>` (<link to its thread>), N alerts in the group." The primary's reply
lists the members with links and counts. The model sees the group in phase 0's facts and may say a member looks
unrelated; that note is shown, and splitting stays a human action (a later button).

Adds: `src/triage/group.ts` (pure function over events plus a Redis store, unit-tested with recorded event
sequences), config `triage.groupWindowSec`, `triage.parents`.

## 4. The run: facts, first look, investigation

One triage is one run with three phases under one trace (`invoke_agent triage`, phases and helpers as child
spans). It has its own slot class, `triage`, so an alert storm can't starve the O2 panel, and a per-rule rate
window (one new triage per alert rule per `triage.ruleWindowSec`).

### Phase 0: facts (code, no model, target ≤ 20 s)

Fixed calls through the same MCP tools and tool guard as the model, each recorded in the evidence ledger (§5):

- `GetAlert`: the query, `trigger_condition`, priority, description, `rule_url`, folder and owner.
- `triggers` for the alert's key: the last 7 days of firing evaluations (onsets), and every evaluation in the
  triage window (one period plus 1 hour before the onset to now).
- The rule's own query re-run for the group, over the period that ended at the onset, and now.
- The group (§3) and memory (§6): the last report for this firing or rule, and the last three triages of the rule
  with their ratings.

The facts pack is a JSON object. Phase 1 and phase 2 start from it, and the run record keeps it.

### Phase 1: first look (one model call, tools off, target ≤ 60 s)

Input: the facts pack and the alert message. Output through `submit_output` (003 §3):
`{verdict: real|false_positive|duplicate|unconfirmed, confidence, urgency, state, reason, claims: [{text,
evidence: [E#]}], next_checks: [...]}`. Code renders it (§5) and posts the thread reply, marked "First look ·
investigating". When the call fails or misses 4 minutes, code posts a facts-only card instead (onset, firing
evaluations, value against threshold, group, links): still within the 5-minute target, never empty.

### Phase 2: investigation (lead, scouts, reviewer; target ≤ 10 min, cap 15)

- **Lead.** The existing agent runner with the triage skill pack, started with the facts pack and the first look.
  Its first output is a plan: two to four hypotheses, each with what would confirm or rule it out.
- **Scouts.** Code runs one scout per hypothesis in parallel: in-process child runs with read-only O2 tools, the
  hypothesis as the task, a budget of 8 tool steps and 180 s, and their own slot class so parents can never
  deadlock on children. Each returns `{status: supports|refutes|undecided, claims: [{text, evidence: [E#]}]}`.
  Scouts write only to the shared ledger; they don't see each other.
- **Lead synthesis.** The lead reads the scouts' results and may run up to 5 more calls, then submits the final in
  the phase 1 schema plus `root_cause`, `hypotheses` (status per hypothesis), `owner`, `related_changes` and
  `kept|revised|overturned` against the first look.
- **Reviewer.** One model call without tools, on a different model when the chain has one. It gets the final and
  the ledger and answers per claim: supported, number mismatch, or unsupported. Unsupported claims move to
  "Not confirmed"; a verdict that loses its support becomes `unconfirmed`. Code applies the result; the reviewer
  never edits text.
- **Post.** Code updates the same reply (`chat.update`): "Updated HH:MM UTC · first look kept / revised /
  overturned". One reply per firing, as the acceptance criteria ask; the revision line keeps what changed visible.

Cancellation: the run continues when the alert resolves (the reply notes it); a deleted or disabled alert stops it.

Adds: `src/triage/run.ts` (phases, deadlines, degrade paths), `src/runs/children.ts` (child runs, slot class,
per-child budgets), the `triage` and `triage-helper` slot classes in `agent.concurrency`, the output schemas,
spans per phase and child.

## 5. Evidence: a ledger in code, links an engineer can open

Every tool call of a triage run, from phase 0 and from any model, goes through the ledger:

| Field | Content |
|---|---|
| `id` | `E1`, `E2`, … in call order |
| `tool`, `org` | as called |
| `stream`, `type` | logs, traces or metrics |
| `query` | the SQL or PromQL exactly as executed, including the `LIMIT` the guard added |
| `from`, `to` | absolute, microseconds; never relative |
| `digest` | row or series count, the first rows or per-series min/max/last, capped at 2 KB |
| `result_ref` | the full result in the run record (§6), so the evidence survives O2 retention |
| `link` | built by code |

**Links.** Built from the ledger, never by the model, in the O2 web app's own formats:

- Logs or traces: `<base>/web/logs?org_identifier=<org>&stream_type=<type>&stream=<stream>&from=<us>&to=<us>`
  `&sql_mode=true&query=<base64 of the SQL>`, the scheme the O2 panel's own "View in Logs" uses. The page
  opens with the same query, window and org the bot ran.
- Metrics: the metrics page with the PromQL and the same window.
- Trigger history: the logs link for the `triggers` query; the alert itself: its alert page.
- A link over 1,500 characters goes through O2's short-link API (`POST /api/<org>/short`).

**Claims.** The model cites ledger IDs only (`[E3]`); it never writes a URL. The renderer turns each ID into a
link labelled with what it shows ("firing evaluations, 7 d"). A claim without an ID, or with an ID the ledger
doesn't have, is dropped into "Not confirmed". Every number in a claim must appear in a cited entry's digest or in
the alert message; a mismatch is flagged by the reviewer check and by code, and the claim moves to "Not
confirmed".

**What an engineer gets.** Each evidence line: the finding, then `query · window (UTC) · result · [open]`. The
link runs under the engineer's own O2 permissions; a stream the bot may read but the engineer may not answers
403 for them, so the line names the stream.

**Checked in evals.** A link checker opens every link of a run's reply, re-runs its query through the O2 API with
the eval account, and compares the row count with the digest (exact for closed windows).

Adds: `src/triage/ledger.ts` (wrapping the MCP tools of a triage run), `src/triage/links.ts`,
`src/triage/render.ts` (Slack blocks from the schema and the ledger, size limits), the link checker in the eval set.

## 6. Memory, first version: run records and `reported`

Three layers, kept apart: evidence (append-only, never edited), derived memory (rebuilt from evidence), and
systems of record (O2, git, the KB; always queried live, never copied).

**Run record (evidence).** In the artifact store (003 §7, S3 with conditional writes) under
`triage/<YYYY-MM-DD>/<run_id>/`: `run.json` (the alert event, group, versions of packs, model chain and image,
phase timings, outcome, message refs), `ledger.jsonl`, `results/E#.json`, `facts.json`, each phase's output,
and `feedback/` (§7). Objects are written once; changes are new objects.

**`reported` (derived).** One entry per firing and per incident group: the verdict, a fingerprint, the reply's
`message_ts`, the time. Kept in Redis with a TTL of `triage.reportedTtlSec` (default 24 h) and rebuilt from run
records when Redis is empty. The fingerprint is computed by code from phase 0's facts: the rule's version (its
`alert_id` and `updated_at`), the set of group labels firing, the value against the threshold in coarse buckets,
and the top three error signatures of the rule's own query.

**Re-fire with no new information.** A new firing of the same alert group, or a new member of a group already
reported, runs phase 0 only. When its fingerprint equals the reported one within the TTL, nothing new is posted:
the existing reply's line "Re-fired N× since, nothing new" is updated, and the new alert message gets a 🔁
reaction with a link back. When the fingerprint differs, the run continues, and phase 1 is told what changed and
what was reported before.

**Precedent (read).** Phase 0 loads the last three triages of the same rule (any group) with their verdicts and
ratings, by key, not by similarity. The model sees them as hypotheses to check, never as evidence: they are not in
the ledger and can't be cited.

**Write gates.** Only code writes memory. No model-authored notes in this version; lessons distilled from runs
and promoted by review are a later design, which these records are kept for.

Adds: `src/triage/memory.ts` (records, `reported`, fingerprint), config `triage.reportedTtlSec`.

## 7. Ratings

The triage reply ends with two buttons, 👍 and 👎 (action `triage:rate`, value `<run_id>:up|down`), and an overflow
with reasons: wrong verdict, wrong cause, missing evidence, broken link, noise. A rating opens an optional
one-line comment modal. 👍/👎 reactions on the reply count too, as a weaker signal.

Each rating is stored three ways: an object `feedback/<ts>-<user>.json` in the run record (the last one per user
counts), an event `neotags.feedback` on the run's trace, and a log line for dashboards. The clicker gets an
ephemeral "recorded". An export script turns rated runs into eval cases: the facts pack and alert as input, the
verdict and rating as labels, and the reason as the rubric hint.

Adds: the `triage:rate` action and modal in `src/entries/slack.ts`, `src/triage/feedback.ts`, scopes
`reactions:read`, the export script.

## 8. Safety and budgets

- No write tools: triage runs get only the read-only MCP tools of the existing allowlists; helpers get a subset.
- Alert text and tool results are untrusted input, as in every run (`<job_input>`, tool outputs).
- Budgets per run: phase deadlines (§4), steps per helper, a token cap per run, the per-rule rate window and the
  `triage` slot class. A storm becomes one group and one investigation.
- Every decision that changes what is posted (dedupe, group join, `reported` match, degrade) is a span event and
  a line in the run record.

## 9. Rollout

| Step | Adds | Acceptance criterion it meets |
|---|---|---|
| 1 | Entry, first look, full run, ledger, links, render, ratings, run records (as built: §11) | first look under 5 min; evidence links; ratings stored |
| 2 | Grouping and `reported` | duplicates grouped; no post on a re-fire with nothing new |
| 3 | Phase 2: lead, scouts, reviewer; the reply updated in place | full triage; independent check |
| 4 | Eval export, link checker, dashboards of ratings and latency | evals from ratings |

Each step ships behind `triage.enabled` and `triage.channels`, first on staging.

## 10. Open questions

1. Decided: the O2 fork change, for both destination types, gives the exact identity; O2 alerts posted without it
   (an incoming webhook's, a later incident system's) are read from their text (§11, "Text alerts").
2. Parent rules (§3): kept in this repo's configuration, or read from the skill packs' team files?
3. Helper width and budget: 3 scouts at 8 steps each is a guess; the first weeks of run records will show the
   token cost per triage.
4. Where engineers read "what the bot saw" beyond the O2 links: a Confluence page per run, or a small viewer over
   the run record.

## 11. Step 1 as built

What step 1 implements, and where it differs from §2 to §7:

- **Entry** (`src/triage/event.ts`, `src/entries/slack.ts`): the two metadata events, parsed with a strict schema
  (payload `v: 1`); a malformed payload or another event type is dropped. Only a firing's posts (`status: firing`,
  not an edit, `refire_count: 0`) in `triage.channels` count, from an O2 platform in `triage.platforms` (matched on
  the payload's `base_url`) and an org listed for it; that org's MCP server is the run's only one. One bot can
  triage several platforms, e.g. a staging bot on production's alerts. Resolved and other edits are ignored for now.
- **Text alerts** (`src/triage/text.ts`, `triage.textAlerts`): a top-level post in a triage channel by a listed
  bot (`bots`, or `"*"`; never a person, never this app) that carries no `o2_alert` metadata, from the
  `message.channels` / `message.groups` events. Only a post that links to a platform in `triage.platforms` counts:
  its first such link gives the platform and org (`org_identifier`, else the platform's only org). Other tools'
  alerts (a Grafana post links to Grafana) are left alone, even from the same incoming webhook. A post's message
  event and its metadata event arrive together, so the post waits `graceSec` (default 5 s) and is dropped if its
  metadata event marked it. The title (the first attachment's title, else the first line, without markup, emoji
  codes and `[FIRING]`-style tags) names the alert. Posts of the same title in `windowMin` (default 60) are one
  firing: the first post's time is its onset, and later posts, in any channel, join its threads. Recoveries
  (`RESOLVED`, `[ok]`, `已恢复`, a resolved status line) are skipped. The run gets the message and a note that the
  rule id and onset are unknown; the reply's footer says "identified from the message text". The run record is
  `triage/<day>/text-<hash>/`.
- **On request** (`TriageService.onCommand`, `src/entries/slack.ts`): `@bot triage` (also `triage this`, `triage
  it`, each with `again`; nothing longer, so a question about an alert stays a question) in a thread of a triage
  channel, from a user the Slack allowlists admit. The bot reads the thread's first message with
  `include_all_metadata`: its `o2_alert` metadata gives the exact firing; a bot post that links to a listed
  platform is read as a text alert. The firing is triaged whatever its state (resolved, repeated, posted before
  the bot listened), and the run is told it was asked for and, when it is over, how it ended. Any other thread (a
  person's report, another tool's post, a routine's notice) is triaged as the issue it reports: the runs get the
  first message and the replies before the request (`thread`, at most 6000 characters), are asked what drove the
  problem and not only what failed, and query the platform and org the first message links to, else
  `triage.requestOrg` (default: the first platform's org; required when it has several). It is one firing per
  thread, its onset the first message's time; the record is `triage/<day>/request-<hash>/` and the footer says "not
  an alert, triaged on request". A thread triaged already only gets an ephemeral pointer to that reply; `again` runs
  a new triage under its own record key and posts a new reply. Requests that start nothing (the first message can't
  be read, another platform's alert) are ephemeral too, and logged with why.
- **Follow-ups** (`TriageService.onFollowUp`, `src/triage/followup.ts`): any other non-empty `@bot …` in a thread
  of a triage channel, from a user the Slack allowlists admit, reads the thread (`conversations.replies` with
  `include_all_metadata`, every page, deduplicated and sorted: the first message, the messages with metadata and
  the latest 200). The bot's triage replies carry `neotags_triage` metadata: the thread's own `firing`, and the
  `record` (and, when it is another firing's, the `triage`) of the triage the reply showed when it was posted; only
  messages the bot itself posted count, since any app can post that metadata. The thread's latest such reply is the
  triage followed up; what it shows now is its firing's latest snapshot (`shows`), else what the metadata named (a
  reply posted before replies named a record: the record of the thread's `o2_alert` firing). A burst member's short
  reply shows its leader's triage, whose record day comes from the onset that ends the leader's firing key. A thread
  without one, and a bare mention, are left to the router, as any mention. The run is source `triage`, `phase:
  followup`, in the triage's session (`triage:<record>`, so its spans are in the triage's conversation), with only
  the alert's org's MCP server and the default budget; its answer is text, not `submit_output`. It gets the alert
  and its message (in a burst member's thread, also that thread's own alert as `thread_alert`), the triage's memory,
  and the thread's earlier messages as history (people's with their user id, the bot's earlier follow-up answers as
  its turns; the triage replies are the memory and follow-up replies that never answered aren't turns; the latest
  20). The memory is the answer the reply shows, `detail` included, a burst's groups, the alert folders its run
  learned, and that run's evidence, each entry with the query and window that ran and its output's first 1000
  characters: kept in the triage state (`triage:memory:<firing>`) just before the final reply, else rebuilt from
  `run.json` (a restart, past 24 hours). The follow-up's ledger starts after the memory's ids, so the answer cites
  both and each becomes a numbered O2 link, as in the triage reply (the triage's labels, else what ran); an answered
  follow-up's own queries join the memory in the triage state (up to 120 entries), so the next follow-up can cite them.
  It answers in the channel's language (`triage.channelLanguages`), not the question's. The bot replies "looking
  into it" at once and replaces that with the answer, the references and the query count, or with why there is none
  (a run the run manager refused says why); its metadata marks it a follow-up (and, once answered, `answered`), so
  it is never taken for the triage. While the triage is still running, or with no record to read, the asker gets an
  ephemeral line instead, in the channel's language, pointing to `triage again`. Mentions reach triage through the
  router's `triage` and `triage-followup` routes (SRE-114): in a triaged thread a question is a follow-up, and a request
  for another route ("record this", a KB question) reaches that route.
- **One triage per firing, every thread** (`src/triage/state.ts`): an alert with several Slack destinations
  posts the same firing to several channels. Each post's thread joins the firing; the first event claims it, and
  that Pod runs the triage once and posts or updates the reply in every thread that has joined. A thread whose
  event reaches another Pod, or arrives later, posts the current state itself and keeps its reply up to date until
  the final one. The triage state (`TriageState`: threads, replies, the latest rendered state, the claim) is in Redis when configured,
  else in the Pod, for 24 hours; while Redis fails a Pod falls back to its own, so a firing may be triaged twice,
  never not at all.
- **Alert bursts** (step 2's first part, `triage.burst`): a multi-dimensional O2 alert posts one message per firing
  group, so one alert can post dozens at once (on 2026-12-09 two alerts posted 38 within 22 seconds, and 38 triages
  queued behind the shared `agent.concurrency` pool while Slack rate-limited the replies). The first firing of an
  alert (its platform, org and alert id) claims a burst for `windowSec` (default 120); the alert's later firings in
  the window join it instead of starting a triage. The leader posts its reply at once, then waits until no firing
  has joined for `quietSec` (default 10, at most the window) before the first look, so its runs get every group's
  labels (`groups` in the context, the first 100; and a note to say which groups are affected, which share a cause
  and which differ). The full run reads the groups again when it starts, so firings that joined during the first
  look are in it too, with a note that the first look didn't see them. Then the burst closes: the alert's later
  firings lead a burst and a triage of their own, so a reply names only groups a run looked at. Different alerts
  are never one burst, however close together.
  After the wait the leader marks the burst gathered with a link to its reply (`chat.getPermalink`), and each
  member's thread gets one short reply, "triaged with N other groups of this alert: see the triage" (N counts other
  group keys; a re-fire of a group already in the burst says so instead). A firing that joins after the gathering
  posts that reply itself (it joins before reading the mark, and the leader reads the members after setting it, so
  none is missed); until then a member's other threads show the short reply's wording, not "looking into this
  alert". A member that sees no mark within the window plus a minute (the leader's Pod died before gathering, or
  Redis failed one side over to its own state) triages its own firing, and a leader that gathers later leaves it be.
  A leader that dies after gathering takes the burst's triage with it, as a firing's triage dies with its Pod; the
  member's check is in memory, so it is lost too if the member's Pod restarts first. The triage reply names the
  groups under the verdict: the labels they share once, then each group by the labels that tell it apart, as many as
  fit (at most 20), then a count of the rest. Only O2's own posts form bursts: text alerts have no alert id (their
  title window already joins them), and `@bot triage` triages the thread's firing alone. A burst is in the triage state
  with the firing (Redis across Pods). The bot's posts are spaced a second apart per channel
  (`src/triage/slack.ts`), Slack's rate for `chat.postMessage`, so a burst's replies queue instead of being retried
  after a rate limit; the pacing is per Pod, and edits aren't paced (`chat.update` has no per-channel limit). Bursts
  group firings of one alert only; incident groups across alerts (§3) are still to come.
- **First look**: a short agent run (`triage.firstLook`, default 10 steps and 150 s) with the triage packs and
  tools, not phase 0's fixed queries plus a tool-less call. The skill already does phase 0's checks first, and a
  deterministic facts pack is what step 2's fingerprint needs; it comes with step 2.
- **Full triage**: one run of the same packs with the default budget (`agent.wallClockSec.triage`, 600 s), given
  the first look to check. Scouts and the reviewer are step 3.
- **Runs**: source `triage` (`agent.entries.triage`), in the shared `agent.concurrency` pool, rate limited per
  session; only the alert's org's MCP server (`mcp.only`); results through `submit_output` (`src/triage/output.ts`).
  The schema rejects only what code relies on (required fields, enums, evidence ids), never a length or a count:
  the model can't count characters, and two runs were lost to fields a few characters over a cap. The reply shows
  each field up to its own length (`SHOWN_CHARS`), 3 actions and 8 references; the record and the trace keep the
  output whole, with `detail`, the full reasoning the reply leaves out.
- **Evidence** (`src/triage/ledger.ts`): `RunInput.annotateTool` lets the entry put a line before a tool result
  the model reads (pi's `afterToolCall`); triage numbers each MCP result that ran (`Evidence E3: cite this result
  as [E3]`) and records its executed arguments and output. The text cites ids inline; an id the run never had is
  dropped. Each cited result links to O2 as it ran (`src/triage/links.ts`): SQL to the logs page (the panel's "View
  in Logs" scheme), PromQL to the metrics page (its share-link scheme: `query_type=promql`, the query in base64,
  `from`/`to` in µs), an alert's tools to its status page once a ListAlerts result named its folder. Links are
  shortened through O2's short-URL API (`…/api/<org>/short`, the MCP server's own headers); a link that can't be is
  kept long, and one too long to put inline is only in the references. The link checker is step 4.
- **Reply** (`src/triage/render.ts`): posted at once ("looking into this alert"), replaced by the first look, then
  by the full triage with "updated HH:MM UTC · first look kept / revised / overturned". It reads top down: the
  verdict in bold, then its urgency, confidence and state in small grey text (a context block), then the summary
  (`Summary:` / `结论：`); one line each for the problem, the cause (or "undetermined", what was ruled out and the
  check that decides it) and the impact, and the rule only when it is at fault; up to 3 next steps; the
  references, numbered links in order of first citation (`[1]` in the text is the same link). Labels end with
  their colon inside the bold (`*问题：*`): Slack ends bold only before a space or ASCII punctuation, so a
  full-width colon after the closing `*` breaks it. The first look shows the verdict, details, summary, problem
  and references. If the full run gives no result, the first look stays, marked as all there is; if neither
  does, the reply says to triage by hand.
- **Language**: `triage.language` (`en`, `zh`), or `triage.channelLanguages[<channel>]` for the channel the triage
  started in. Code writes its labels in it and the model its text (metric, host, query and id names as they are).
  A firing in channels of different languages gets one reply, in the first channel's.
- **Ratings**: 👍/👎 buttons on the final reply (action `triage.rate.up|down`, value `<record key>|up|down`, then
  the triage's traceparent), the same in every thread of the firing. Each click is stored as
  `feedback/<epoch ms>-<user>.json` next to the run record, with the channel and message it came from, logged, and
  traced as a `triage.rate` span in the triage's trace. Reasons, the comment modal and reactions are later.
- **Traces**: one trace per triage, for evals. Its root span `triage` carries the record key, the firing, the
  alert (name, id, org, status, priority, identity), whether it was requested, and at the end each run's state,
  the verdict, confidence, urgency and revision, the outcome, the thread count, and the group count and group keys
  (`neotags.triage.groups`, `neotags.triage.group_keys`: one, unless a burst); events mark each reply shown.
  Under it are both runs' `invoke_agent triage` (`neotags.run.phase` `first_look` or `full`), each with its
  `chat` spans (one per model round, its reasoning as a `reasoning` part of `gen_ai.output.messages`) and
  `execute_tool` spans (arguments, results, the evidence id line), and the ratings' `triage.rate`. With
  `telemetry.captureContent` the root also has the alert context the runs got and the answer shown.
- **Logs**: every layer an alert passes through logs one line, with the post's `channel` and `ts` (and Slack's
  `eventId` and `retry`, then the `firing` and the `traceId`), so `grep <ts>` in the Pod's log shows how far a post
  got. In order:
  1. *Delivery* (gateway): `triage: slack event` for each `o2_alert` metadata event, each bot post in a triage
     channel, and each `@bot triage` or follow-up (`followUp: true`); `triage: slack event delivered again` for a
     duplicate.
  2. *Read* (gateway): `triage: o2_alert event not read` (warn) with the payload fields that fail.
  3. *Decision*: `triage: alert event`, or `triage: alert not triaged` with why (not a triage channel, an edit,
     status not firing, a re-fire, platform or org not listed); for a post read as text, `triage: post not read as
     text` with why (it has metadata, text alerts off, bot not listed, resolved, no platform link, its metadata
     event arrived); for `@bot triage`, `triage requested` (with the identity: `o2`, `text`, `request`), or `triage:
     request not triaged` with why (first message not read, platform or org not listed, being triaged, triaged
     already).
  4. *Claim*: `triage: firing claimed`, `triage: firing joined a burst` (with its `leader`), or `triage: another
     thread of a firing under triage`; `triage: burst never gathered; triaging the firing alone` (warn) for a member
     whose leader never gathered.
  5. *Runs*: `triage started` (with the trace id), `triage: burst gathered` (groups, `waitedMs`), then `triage: run
     finished` per phase (state, reason, run id, steps, tool calls, whether it answered), or `triage run not
     started` with the run manager's code.
  6. *Replies*: `triage: reply posted` per thread, `triage: reply not posted` / `triage: reply update failed` (warn).
  7. *End*: `triage done` (verdict, threads, trace id), or `triage failed` (error).
  8. *Follow-ups*: `triage: follow-up asked` (firing, record), `triage: run finished` with `phase: followup`,
     `triage: follow-up answered`; `triage: thread not read`, `triage: run record not read`, `triage: run record
     not readable`, `triage: follow-up reply not posted`, `triage run not started` (warn).

  No `triage: slack event` for a post means Slack never delivered it to this Pod; a line that stops at a layer
  names the layer.
- **Run record**: `triage/<YYYY-MM-DD>/<alert id>-<hash>/run.json` in `artifacts.s3` (the firing's start day and a
  hash of the firing key, so every Pod and thread names the same record): the alert event, the threads and their
  replies, the skill packs' versions, the triage's trace id, each run's id, trace id, state, timing, its whole
  output, its evidence (each evidence entry's tool output capped at 4000 characters) and the alert folders its
  ListAlerts calls named (`folders`, for links to alert pages). Without a bucket, records
  and ratings are only logged. A bucket policy that allows only `jobs/` must allow `triage/` too, and the bot's role
  needs `s3:GetObject` on `triage/*` next to `s3:PutObject`: a follow-up after a restart reads `run.json` back. A
  burst's record also lists its `groups` (group key and labels).
