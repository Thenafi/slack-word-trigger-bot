import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { ALIAS_PATTERN, AUTOMATIONS_CHANNEL, defaultEmail } from '../src/config.js';
import { importSql } from '../scripts/import-sql.js';
import { enqueue, runJobs, scheduled } from '../src/jobs.js';

const admin = 'Basic ' + btoa('owner:pa:ss');
const channel = AUTOMATIONS_CHANNEL;
const rule = { pattern: 'ping', response: 'pong', type: 'temporary', delay: 300000 };
let mf, db, calls, apiFetch;
before(async () => {
  const bundle = await build({ entryPoints: ['src/index.js'], format: 'esm', target: 'es2022', bundle: true, write: false });
  const outbound = async req => {
    assert.equal(req.headers.get('Authorization'), 'Bearer test-token');
    const url = new URL(req.url);
    const data = req.method === 'POST' ? await req.json() : null;
    calls.push({ url, data });
    if (url.pathname === '/api/files.info') return Response.json({ ok: true, file: {
      mimetype: 'text/html', url_private_download: 'https://files.slack.com/files/test',
    } });
    if (url.hostname === 'files.slack.com') return Response.json({
      To: '"automations" <automations@castlehost.slack.com>',
      'body-plain': 'Forwarded alert https://www.cursor.com/',
      'body-html': '<a href="https://supabase.com/path?token=private">Details</a>',
    });
    if (url.pathname === '/api/chat.postMessage') return Response.json({ ok: true, channel, ts: '222.001' });
    if (url.pathname === '/api/chat.delete') return Response.json({ ok: true });
    throw new Error('Unrecognized network destination');
  };
  mf = new Miniflare({
    host: '127.0.0.1',
    workers: [{
      config: {
        name: 'bot', compatibilityDate: '2025-12-01',
        manifest: {
          mainModule: 'bot.mjs', modulesRoot: process.cwd(),
          modules: { 'bot.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } },
        },
        env: {
          ADMIN_USERNAME: { type: 'text', value: 'owner' },
          ADMIN_PASSWORD: { type: 'text', value: 'pa:ss' },
          SLACK_BOT_TOKEN: { type: 'text', value: 'test-token' },
          SLACK_SIGNING_SECRET: { type: 'text', value: 'test-secret' },
          DB: { type: 'd1', id: 'DB' },
        },
        exports: {},
      },
      dev: { rootPath: process.cwd(), outboundService: { type: 'fetcher', handler: outbound } },
    }],
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const schema = readFileSync('migrations/0001_bot.sql', 'utf8').replace(/^--.*$/gm, '');
  await db.batch(schema.split(';').filter(s => s.trim()).map(s => db.prepare(s)));
  apiFetch = async (path, method = 'GET', body, auth = admin, headers = {}) => {
    const response = await mf.dispatchFetch('https://bot.example' + path, {
      method, headers: { Authorization: auth, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const data = await response.text();
    return { status: response.status, data: data.startsWith('{') || data.startsWith('[') ? JSON.parse(data) : data,
      etag: response.headers.get('etag') };
  };
});
beforeEach(async () => {
  calls = [];
  await db.batch(['DELETE FROM jobs', 'DELETE FROM api_keys', 'DELETE FROM email_checks',
    'UPDATE bot_config SET revision=0, triggers=NULL, email=NULL'].map(s => db.prepare(s)));
});
after(async () => { await mf?.dispose(); });

async function key(scope = 'read') {
  const res = await apiFetch('/admin/api/keys', 'POST', { scope, name: 'agent' });
  assert.equal(res.status, 201);
  return { id: res.data.id, auth: 'Bearer ' + res.data.token };
}

function signed(body, timestamp = Math.floor(Date.now() / 1000)) {
  const hash = createHmac('sha256', 'test-secret').update('v0:' + timestamp + ':' + JSON.stringify(body)).digest('hex');
  return { 'X-Slack-Request-Timestamp': String(timestamp), 'X-Slack-Signature': 'v0=' + hash };
}

test('rejects missing, altered and stale Slack signatures and handles URL verification', async () => {
  const body = { type: 'url_verification', challenge: 'test' };
  const send = headers => apiFetch('/events', 'POST', body, '', headers);
  assert.equal((await send({})).status, 403);
  assert.equal((await send(signed({ ...body, challenge: 'other' }))).status, 403);
  for (const skew of [-360, 360]) assert.equal((await send(signed(body, Math.floor(Date.now() / 1000) + skew))).status, 403);
  assert.deepEqual((await send(signed(body))).data, { challenge: 'test' });
});

test('admin auth, cross-site write protection, scoped API keys, revocation and no plaintext token at rest', async () => {
  for (const auth of ['', 'Basic !!!', 'Basic ' + btoa('owner:incorrect')]) {
    assert.equal((await apiFetch('/admin/api/config', 'GET', undefined, auth)).status, 401);
  }
  assert.equal((await apiFetch('/admin/api/keys', 'POST', { name: 'x' }, admin, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await apiFetch('/api/v1/config')).status, 401);
  const { id, auth } = await key();
  const stored = await db.prepare('SELECT * FROM api_keys').first();
  assert.ok(!JSON.stringify(stored).includes(auth.slice(7)));
  const listed = (await apiFetch('/admin/api/keys')).data;
  assert.deepEqual(Object.keys(listed[0]).sort(), ['created_at', 'id', 'name', 'scope']);
  assert.equal((await apiFetch('/api/v1/triggers', 'POST', rule, auth)).status, 403);
  assert.equal((await apiFetch('/api/v1/keys', 'GET', undefined, auth)).status, 404);
  assert.equal((await apiFetch('/admin/api/keys', 'GET', undefined, auth)).status, 401);
  const first = await apiFetch('/api/v1/config', 'GET', undefined, auth);
  assert.deepEqual(first.data.email, defaultEmail());
  assert.deepEqual(first.data.triggers, []);
  assert.equal((await apiFetch('/admin/api/keys/' + id, 'DELETE')).status, 200);
  assert.equal((await apiFetch('/api/v1/config', 'GET', undefined, auth)).status, 401);
});

test('rules keep order, extra fields and explicit opt-outs, reject invalid and stale edits', async () => {
  const { auth } = await key('write');
  const send = (path, method, body, headers) => apiFetch('/api/v1/' + path, method, body, auth, headers);
  const alias = { pattern: ALIAS_PATTERN, regex: true, response: 'alias', channels: [channel], description: 'keep' };
  const bulk = await apiFetch('/admin/api/triggers', 'POST', [rule, alias]);
  assert.equal(bulk.data.success, true);
  const { data, etag } = await send('triggers');
  assert.equal(data[1].matchEmailRecipients, true);
  assert.equal(data[0].delay, 300000);
  const path = 'triggers/' + data[1].id;
  assert.equal((await send(path, 'PATCH', { matchEmailRecipients: false }, { 'If-Match': etag })).status, 200);
  assert.equal((await send('triggers', 'PUT', [], { 'If-Match': etag })).status, 412);
  assert.equal((await send(path)).data.description, 'keep');
  assert.equal((await send(path)).data.matchEmailRecipients, false);
  for (const body of [{ pattern: '' }, { regex: true, pattern: '[' }, { type: 'temporary', delay: -1 }, { channels: 'C' }]) {
    assert.equal((await send(path, 'PATCH', body)).status, 400);
  }
  const created = await send('triggers', 'POST', { ...rule, delay: 600000 });
  assert.equal(created.status, 201);
  assert.equal((await send('triggers/' + created.data.id)).data.delay, 600000);
  assert.equal((await send('triggers/' + created.data.id, 'DELETE')).data.deleted, true);
  assert.equal((await send('triggers')).data.length, 2);
  assert.equal((await send('email-settings', 'PATCH', { enabled: false, trustedHosts: ['WWW.AIRBNB.COM', 'www.airbnb.com'] })).status, 200);
  assert.deepEqual((await send('email-settings')).data, { ...defaultEmail(), enabled: false, trustedHosts: ['www.airbnb.com'] });
  for (const host of ['*.booking.com', 'vrbo.com/other', 'a@host.com', 'bad..com', 'https://www.vrbo.com']) {
    assert.equal((await send('email-settings', 'PATCH', { trustedHosts: [host] })).status, 400);
  }
  const snapshot = await send('config');
  assert.equal((await send('config', 'PUT', { ...snapshot.data, triggers: [], email: { enabled: 'true' } })).status, 400);
  assert.deepEqual((await send('config')).data, snapshot.data);
  assert.ok((await send('providers')).data.Vrbo.includes('accounts.expediagroup.com'));
});

test('full Worker handles linked Slackbot event shape, reads JSON file and produces exactly one warning on retries', async () => {
  const alias = { pattern: ALIAS_PATTERN, regex: true, response: 'alias', channels: [channel] };
  await apiFetch('/admin/api/triggers', 'POST', [alias]);
  const event = { type: 'message', channel, user: 'USLACKBOT', bot_id: 'B07MBEX645D',
    ts: '1795814942.973239', text: '', files: [{ id: 'FTEST', mimetype: 'text/html' }] };
  const body = { type: 'event_callback', event_id: 'E1', event };
  const send = () => apiFetch('/slack/events', 'POST', body, '', signed(body));
  const responses = await Promise.all([send(), send()]);
  assert.ok(responses.every(res => res.status === 200));
  for (let i = 0; i < 80; i++) {
    if ((await db.prepare("SELECT id FROM jobs WHERE status='done'").first())) break;
    await pause(25);
  }
  const posts = calls.filter(c => c.url.pathname === '/api/chat.postMessage');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].data.thread_ts, event.ts);
  assert.ok(!posts[0].data.text.includes('private'));
  assert.match(posts[0].data.text, /supabase\[\.\]com/);
  const status = (await apiFetch('/admin/api/status')).data;
  assert.equal(status.checks.length, 1);
  assert.equal(status.checks[0].verdict, 'review');
  assert.deepEqual(status.jobs, []);
  assert.ok(!JSON.stringify(status).includes('token='));
  assert.equal((await db.prepare('SELECT payload FROM jobs').first()).payload, null);
});

test('D1 deletes only the returned bot ts, at 5 or 10 minutes, including after duplicate events', async t => {
  let now = Date.now() + 10000;
  const env = { DB: db, SLACK_BOT_TOKEN: 'fake' };
  const posted = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    posted.push([url, JSON.parse(options.body)]);
    return Response.json({ ok: true, channel: 'CPOSTED', ts: '555.666' });
  });
  for (const delay of [300000, 600000]) {
    const id = 'E' + delay;
    const replies = [{ kind: 'rule', channel, thread_ts: '100.000', text: 'test', delay }];
    await enqueue(db, id, {}, replies);
    await Promise.all([runJobs(env, id, () => now), runJobs(env, id, () => now)]);
    await enqueue(db, id, {}, replies);
    assert.equal(posted.length, 1);
    const job = await db.prepare('SELECT * FROM jobs WHERE event_id=?').bind(id).first();
    assert.equal(job.due_at, now + delay);
    assert.equal(job.action, 'delete');
    assert.equal(job.message_ts, '555.666');
    assert.equal(job.payload, null);
    await runJobs(env, null, () => now + delay - 1);
    assert.equal(posted.length, 1);
    now += delay;
    await runJobs(env, null, () => now);
    assert.deepEqual(posted.pop(), ['https://slack.com/api/chat.delete', { channel: 'CPOSTED', ts: '555.666' }]);
    posted.pop();
    await runJobs(env, null, () => now);
    assert.equal(posted.length, 0);
  }
});

test('Slack Retry-After, expired leases and already deleted messages are handled', async t => {
  let now = Date.now() + 2000;
  const env = { DB: db, SLACK_BOT_TOKEN: 'fake' };
  const responses = [
    Response.json({ ok: true, ts: '333.44' }),
    new Response('', { status: 429, headers: { 'Retry-After': '121' } }),
    Response.json({ ok: false, error: 'message_not_found' }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await enqueue(db, 'event', {}, [{ kind: 'rule', channel, text: 'test', delay: 10 }]);
  const job = () => db.prepare('SELECT * FROM jobs').first();
  await runJobs(env, null, () => now);
  now += 10;
  await runJobs(env, null, () => now);
  assert.equal((await job()).due_at, now + 121000);
  assert.equal((await job()).attempts, 1);
  await runJobs(env, null, () => now + 120999);
  assert.equal(responses.length, 1);
  await db.prepare('UPDATE jobs SET lease_until=?').bind(now + 122000).run();
  await runJobs(env, null, () => now + 121000);
  assert.equal(responses.length, 1);
  await runJobs(env, null, () => now + 122000);
  assert.equal((await job()).status, 'done');
  await db.prepare('UPDATE jobs SET due_at=1').run();
  await scheduled({ scheduledTime: 0 }, env);
  assert.equal(await job(), null);
});

test('the migration round-trips private UTF-8 data of different sizes and never overwrites rules', async () => {
  for (const repeats of [1, 3000]) {
    const text = JSON.stringify([{ pattern: 'a', response: "quoted ' text; 🐙\n".repeat(repeats) }]);
    const statements = importSql(text).split(';').filter(s => s.trim());
    assert.ok(statements.every(statement => Buffer.byteLength(statement) < 100000));
    const apply = async () => db.batch(statements.map(statement => db.prepare(statement)));
    await db.prepare('UPDATE bot_config SET triggers=NULL,revision=0').run();
    await apply();
    await apply();
    const row = await db.prepare('SELECT * FROM bot_config').first();
    assert.equal(row.revision, 1);
    assert.equal(row.triggers, text);
    await db.prepare("UPDATE bot_config SET triggers='[]'").run();
    await apply();
    assert.equal((await db.prepare('SELECT triggers FROM bot_config').first()).triggers, '[]');
  }
});

test('failed posts are visible, stop automatically and can be retried by an authorized editor', async t => {
  const env = { DB: db, SLACK_BOT_TOKEN: 'fake' };
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error: 'channel_not_found' }));
  await enqueue(db, 'failed', {}, [{ kind: 'rule', channel, text: 'private response', delay: 300000 }]);
  await db.prepare('UPDATE jobs SET attempts=7').run();
  await runJobs(env);
  await runJobs(env, null, () => Date.now() + 86400000);
  assert.equal(fetchMock.mock.callCount(), 1);
  const status = (await apiFetch('/admin/api/status')).data;
  assert.equal(status.failed[0].error, 'channel_not_found');
  assert.ok(!JSON.stringify(status).includes('private response'));
  assert.equal((await apiFetch('/admin/api/retry', 'POST', { id: 'not-a-job' })).status, 404);
  assert.equal((await apiFetch('/admin/api/retry', 'POST', { id: status.failed[0].id })).status, 200);
  assert.equal((await db.prepare("SELECT attempts FROM jobs WHERE status='pending'").first()).attempts, 0);
});
