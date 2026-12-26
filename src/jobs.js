import { check } from './config.js';

const MINUTE = 60_000;
const RETENTION = 7 * 86400_000;
const MAX_ATTEMPTS = 8;

export async function enqueue(db, eventId, event, replies, scan) {
  const now = Date.now();
  const pending = replies.map(({ kind, channel, ...body }) => db.prepare(
    "INSERT INTO jobs (id,event_id,action,channel,payload,due_at) VALUES (?,?,'post',?,?,?) ON CONFLICT(id) DO NOTHING"
  ).bind(eventId + ':' + kind, eventId, channel, JSON.stringify(body), now));
  if (scan) pending.push(db.prepare(
    'INSERT INTO email_checks (event_id,channel,source_ts,checked_at,verdict,hosts) VALUES (?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING'
  ).bind(eventId, event.channel, event.ts, now, scan.verdict, JSON.stringify(scan.hosts)));
  if (pending.length) await db.batch(pending);
}

async function slack(token, job) {
  const deleting = job.action === 'delete';
  const payload = deleting ? null : JSON.parse(job.payload);
  const body = deleting ? { channel: job.channel, ts: job.message_ts } : {
    channel: job.channel, text: payload.text, thread_ts: payload.thread_ts,
    unfurl_links: false, unfurl_media: false,
  };
  const response = await fetch('https://slack.com/api/' + (deleting ? 'chat.delete' : 'chat.postMessage'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(6000),
  });
  if (response.status === 429) return {
    error: 'ratelimited', retryAfter: (Number(response.headers.get('Retry-After')) || 60) * 1000,
  };
  if (!response.ok) return { error: 'http_' + response.status };
  const result = await response.json();
  if (deleting && result.error === 'message_not_found') return { ok: true };
  if (!result.ok) return { error: /^[a-z_]{1,80}$/.test(result.error) ? result.error : 'slack_error' };
  if (!deleting && !/^\d+\.\d+$/.test(result.ts)) return { error: 'missing_post_timestamp' };
  return { ok: true, ts: result.ts, channel: result.channel || job.channel, delay: payload?.delay };
}

async function settle(db, job, result, now) {
  // Only the worker holding the lease may transition this job.
  const condition = ' WHERE id = ? AND lease_until = ?';
  if (!result.ok) {
    const attempts = job.attempts + 1;
    const delay = Math.max(result.retryAfter || 0, MINUTE * 2 ** (attempts - 1));
    const failed = attempts >= MAX_ATTEMPTS;
    await db.prepare(
      'UPDATE jobs SET attempts=?, error=?, due_at=?, status=?, lease_until=0' + condition
    ).bind(attempts, result.error, now + delay, failed ? 'failed' : 'pending', job.id, job.lease_until).run();
    console.warn('Slack delivery failed', job.action, result.error);
  } else if (job.action === 'post' && result.delay) {
    await db.prepare(
      "UPDATE jobs SET action='delete', channel=?, message_ts=?, payload=NULL, due_at=?, attempts=0, error=NULL, lease_until=0" +
      condition
    ).bind(result.channel, result.ts, now + result.delay, job.id, job.lease_until).run();
  } else {
    await db.prepare(
      "UPDATE jobs SET status='done', payload=NULL, due_at=?, lease_until=0, error=NULL" + condition
    ).bind(now, job.id, job.lease_until).run();
  }
}

// Fast path after an event, and recovery path from the every-minute trigger.
// Claim jobs atomically so overlapping scheduled invocations and retries cannot
// normally send the same response. Expired leases also cover a terminated Worker.
export async function runJobs(env, eventId = null, clock = Date.now) {
  const now = clock();
  const where = "status='pending' AND due_at<=? AND lease_until<=?" + (eventId ? ' AND event_id=?' : '');
  const args = eventId ? [now, now, eventId] : [now, now];
  const { results } = await env.DB.prepare(
    'UPDATE jobs SET lease_until=? WHERE id IN (SELECT id FROM jobs WHERE ' + where +
    ' ORDER BY due_at LIMIT 12) RETURNING *'
  ).bind(now + 2 * MINUTE, ...args).all();
  const paused = new Map();
  for (const job of results) {
    if (paused.has(job.action)) {
      await env.DB.prepare(
        "UPDATE jobs SET due_at=MAX(due_at,?),lease_until=0 WHERE id=? AND lease_until=?"
      ).bind(paused.get(job.action), job.id, job.lease_until).run();
      continue;
    }
    let result;
    try {
      result = await slack(env.SLACK_BOT_TOKEN, job);
    } catch {
      result = { error: 'network_error' };
    }
    // A transient D1 failure after posting must not immediately resend the post.
    const completedAt = clock();
    try { await settle(env.DB, job, result, completedAt); }
    catch { await settle(env.DB, job, result, completedAt); }
    if (result.retryAfter) paused.set(job.action, completedAt + result.retryAfter);
  }
}

export async function scheduled(controller, env) {
  await runJobs(env);
  if (new Date(controller.scheduledTime).getUTCMinutes() === 0) {
    const before = Date.now() - RETENTION;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM jobs WHERE status!='pending' AND due_at < ?").bind(before),
      env.DB.prepare('DELETE FROM email_checks WHERE checked_at < ?').bind(before),
    ]);
  }
}

export async function readStatus(db) {
  const [counts, failed, recent] = await db.batch([
    db.prepare("SELECT action,status,COUNT(*) AS count,MIN(due_at) AS next FROM jobs WHERE status!='done' GROUP BY action,status"),
    db.prepare("SELECT id,channel,action,attempts,error FROM jobs WHERE status='failed' ORDER BY due_at DESC LIMIT 20"),
    db.prepare('SELECT channel,source_ts,checked_at,verdict,hosts FROM email_checks ORDER BY checked_at DESC LIMIT 20'),
  ]);
  return { jobs: counts.results, failed: failed.results,
    checks: recent.results.map(row => ({ ...row, hosts: JSON.parse(row.hosts) })) };
}

// Slack reports a token's granted scopes in a response header.
export async function slackAccess(token) {
  try {
    const response = await fetch('https://slack.com/api/auth.test', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal: AbortSignal.timeout(6000),
    });
    const result = await response.json();
    if (!result.ok) return { error: String(result.error) };
    const granted = (response.headers.get('x-oauth-scopes') || '').split(',').map(scope => scope.trim());
    return { missingScopes: ['chat:write', 'files:read'].filter(scope => !granted.includes(scope)) };
  } catch { return { error: 'network_error' }; }
}

export async function retryJob(db, id) {
  check(typeof id === 'string', 'Supply a failed job ID.');
  const row = await db.prepare(
    "UPDATE jobs SET attempts=0, status='pending', due_at=?, error=NULL WHERE id=? AND status='failed' RETURNING id"
  ).bind(Date.now(), id).first();
  check(row, 'Failed job not found.', 404);
  return { queued: true };
}
