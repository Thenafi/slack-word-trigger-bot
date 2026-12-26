import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ALIAS_PATTERN, AUTOMATIONS_CHANNEL, defaultEmail } from '../src/config.js';
import { importSql } from '../scripts/import-sql.js';
import { enqueue, runJobs, scheduled } from '../src/jobs.js';
import { mcp } from '../src/mcp.js';
import { planMessage } from '../src/messages.js';

const admin = 'Basic ' + btoa('owner:pa:ss');
const mcpKey = 'f'.repeat(64);
const channel = AUTOMATIONS_CHANNEL;
const rule = { pattern: 'ping', response: 'pong', type: 'temporary', delay: 300000 };
let mf, db, calls, apiFetch;
before(async () => {
  const bundle = await build({ entryPoints: ['src/index.js'], format: 'esm', target: 'es2022', bundle: true, write: false });
  const outbound = async req => {
    const url = new URL(req.url);
    if (url.hostname === 'security.cloudflare-dns.com') {
      assert.equal(req.headers.get('Authorization'), null);
      return Response.json({ Status: 0, Answer: [{ data: url.searchParams.get('name') === 'malware.example' ? '0.0.0.0' : '192.0.2.1' }] });
    }
    assert.equal(req.headers.get('Authorization'), 'Bearer test-token');
    if (url.pathname === '/api/conversations.history') {
      const mail = links => ({ mimetype: 'text/html', content: JSON.stringify({ To: 'a@example.com', 'body-plain': 'private words ' + links }) });
      return Response.json({ ok: true, has_more: !url.searchParams.get('latest'), messages: [
        { user: 'USLACKBOT', ts: '9.1', files: [mail('https://www.airbnb.com/a https://www.airbnb.com/b http://plain.example')] },
        { user: 'U1', ts: '8.1', text: 'https://chat.example' },
        { user: 'USLACKBOT', ts: '7.1', files: [mail('https://www.airbnb.com/c https://stripe.example/?t=secret')] }] });
    }
    if (url.pathname === '/api/auth.test') return Response.json({ ok: true }, { headers: { 'x-oauth-scopes': 'chat:write,channels:history' } });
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
          MCP_API_KEY: { type: 'text', value: mcpKey },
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
  await db.batch(['DELETE FROM jobs', 'DELETE FROM email_checks',
    'UPDATE bot_config SET revision=0, triggers=NULL, email=NULL'].map(s => db.prepare(s)));
});
after(async () => { await mf?.dispose(); });

async function connect() {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://bot.example/mcp'), {
    fetch: (url, init) => mf.dispatchFetch(String(url), { ...init, headers: Object.fromEntries(new Headers(init.headers)) }),
    requestInit: { headers: { Authorization: 'Bearer ' + mcpKey } },
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const { text } = result.content[0];
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { client, call };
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

test('admin auth, cross-site write protection and removed key API', async () => {
  for (const auth of ['', 'Basic !!!', 'Basic ' + btoa('owner:incorrect'), 'Bearer ' + mcpKey]) {
    assert.equal((await apiFetch('/admin/api/config', 'GET', undefined, auth)).status, 401);
  }
  assert.equal((await apiFetch('/admin/api/triggers', 'POST', [rule], admin, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await apiFetch('/api/v1/config', 'GET', undefined, 'Bearer ' + mcpKey)).status, 405);
  assert.equal((await apiFetch('/admin/api/keys')).status, 404);
  const first = await apiFetch('/admin/api/config');
  assert.deepEqual(first.data.email, defaultEmail());
  assert.deepEqual(first.data.triggers, []);
});

test('MCP rejects every request without the exact key and fails closed when the key is unset', async () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_rule', arguments: { id: 'keep' } } };
  await apiFetch('/admin/api/triggers', 'POST', [{ ...rule, id: 'keep' }]);
  const accept = { Accept: 'application/json, text/event-stream' };
  for (const auth of ['', 'Bearer', 'Bearer ', 'Bearer ' + mcpKey.slice(1), 'Bearer ' + mcpKey + 'f', 'Bearer undefined', admin, mcpKey]) {
    for (const method of ['POST', 'GET', 'DELETE']) {
      assert.equal((await apiFetch('/mcp', method, method === 'POST' ? list : undefined, auth, accept)).status, 401);
    }
  }
  assert.equal((await apiFetch('/mcp?key=' + mcpKey, 'POST', list, '', accept)).status, 401);
  for (const MCP_API_KEY of [undefined, '']) {
    for (const token of ['', 'undefined', 'null']) {
      const request = new Request('https://bot.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
      assert.equal((await mcp(request, { MCP_API_KEY })).status, 401);
    }
  }
  assert.equal((await apiFetch('/admin/api/triggers')).data.length, 1);
  assert.equal((await apiFetch('/mcp', 'GET', undefined, 'Bearer ' + mcpKey)).status, 405);
});

test('an MCP client can list, create, edit, move, test and delete rules', async () => {
  const { client, call } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['create_rule', 'delete_rule', 'get_email_settings', 'get_status',
    'list_rules', 'move_rule', 'retry_job', 'scan_email_history', 'test_message', 'update_email_settings', 'update_rule']);
  assert.deepEqual(await call('list_rules'), { revision: 0, rules: [] });
  const ping = (await call('create_rule', { ...rule, channels: [channel] })).rule;
  assert.equal(ping.position, 1);
  const first = await call('create_rule', { pattern: 'p[io]ng', regex: true, response: 'first', excludeUsers: ['U1'], position: 1 });
  assert.equal(first.rule.position, 1);
  assert.equal(first.revision, 2);

  const match = args => call('test_message', { channel, ...args });
  assert.equal((await match({ text: 'PING' })).rule.id, first.rule.id);
  assert.deepEqual(await match({ text: 'PING', user: 'U1' }), { matched: true,
    rule: { position: 2, id: ping.id, pattern: 'ping' }, reply: { channel, inThread: true, text: 'pong', deleteAfterMs: 300000 } });
  assert.deepEqual(await match({ text: 'hello' }), { matched: false });
  assert.deepEqual((await call('move_rule', { id: ping.id, position: 1 })).order.map(r => r.id), [ping.id, first.rule.id]);
  assert.equal((await match({ text: 'ping' })).rule.id, ping.id);

  const updated = await call('update_rule', { id: ping.id, changes: { response: 'changed', triggerOnThreads: false } });
  assert.equal(updated.before.response, 'pong');
  assert.equal(updated.rule.response, 'changed');
  assert.equal(updated.rule.delay, 300000);
  assert.equal((await match({ text: 'ping', isThreadReply: true })).rule.id, first.rule.id);
  await call('update_rule', { id: ping.id, changes: { enabled: false } });
  assert.equal((await match({ text: 'ping' })).rule.id, first.rule.id);

  assert.equal((await call('delete_rule', { id: ping.id })).deleted.response, 'changed');
  assert.deepEqual((await apiFetch('/admin/api/triggers')).data.map(r => r.id), [first.rule.id]);
  await call('create_rule', { pattern: '^(?!a033@)[a-z0-9]+@castlehost\\.com$', regex: true, response: 'alias', matchEmailRecipients: true });
  assert.equal((await match({ emailTo: 'Team <A066@castlehost.com>' })).reply.text, 'alias');
  assert.deepEqual(await match({ emailTo: 'a033@castlehost.com' }), { matched: false });
  const marker = (await call('create_rule', { pattern: 'markercode', response: 'skip', matchEmailContent: true })).rule;
  assert.equal((await match({ emailBody: 'Hello\n\nMarkerCode\nbye' })).rule.id, marker.id);
  assert.equal((await match({ emailSubject: 'Re: MarkerCode' })).rule.id, marker.id);
  assert.equal((await match({ emailBody: 'nothing here' })).matched, false);
  assert.ok((await match({ text: 'x', emailBody: 'x' })).error);
  assert.deepEqual(calls, []);
  assert.equal(await db.prepare('SELECT id FROM jobs').first(), null);
});

test('test_message shows whether an email link would cause a warning', async () => {
  const { call } = await connect();
  const links = async args => (await call('test_message', { channel, ...args })).linkCheck;
  await call('update_email_settings', { mode: 'warnings', trustedHosts: ['www.airbnb.com'] });
  await call('create_rule', { pattern: 'markercode', response: 'skip', matchEmailContent: true });

  assert.deepEqual(await links({ emailBody: 'See https://www.airbnb.com/x' }),
    { checked: true, verdict: 'matched', wouldPost: false, reply: null, untrusted: [], dangerous: [] });
  const hidden = await call('test_message', { channel, emailBody: 'MarkerCode', emailHtml: '<a href="https://other.example/x">www.airbnb.com</a>' });
  assert.equal(hidden.reply.text, 'skip');
  assert.equal(hidden.linkCheck.verdict, 'review');
  assert.equal(hidden.linkCheck.wouldPost, true);
  assert.deepEqual(hidden.linkCheck.untrusted, ['other.example']);
  const bad = await links({ emailBody: 'https://malware.example/x' });
  assert.equal(bad.verdict, 'dangerous');
  assert.deepEqual(bad.dangerous, ['malware.example']);
  assert.match(bad.reply, /DANGER/);
  assert.equal((await links({ emailBody: 'no links' })).verdict, 'no_links');
  assert.equal(await links({ emailTo: 'a@example.com' }), undefined);
  assert.equal(await links({ text: 'https://other.example' }), undefined);

  assert.equal((await links({ channel: 'C0OTHER123', emailBody: 'https://other.example' })).checked, false);
  await call('update_email_settings', { mode: 'all' });
  assert.equal((await links({ emailBody: 'https://www.airbnb.com' })).wouldPost, true);
  await call('update_email_settings', { enabled: false });
  assert.match((await links({ emailBody: 'https://other.example' })).reason, /off/);
  assert.deepEqual(calls, []);
  for (const table of ['jobs', 'email_checks']) assert.equal(await db.prepare('SELECT * FROM ' + table).first(), null);
});

test('MCP refuses invalid, unknown and stale edits and leaves the configuration alone', async () => {
  const { call } = await connect();
  await apiFetch('/admin/api/triggers', 'POST', [{ ...rule, id: 'one' }]);
  const before = await call('list_rules');
  for (const [name, args] of [
    ['create_rule', { pattern: '[', regex: true, response: 'x' }], ['create_rule', { pattern: ' ', response: 'x' }],
    ['create_rule', { pattern: 'x', response: 'x', chanels: [channel] }], ['create_rule', { pattern: 'x', response: 'x', position: 9 }],
    ['create_rule', { pattern: 'x', response: 'x', channels: ['#general'] }],
    ['update_rule', { id: 'one', changes: {} }], ['update_rule', { id: 'one', changes: { id: 'two' } }],
    ['update_rule', { id: 'one', changes: { delay: -1 } }], ['update_rule', { id: 'missing', changes: { response: 'x' } }],
    ['update_rule', { id: 'one', changes: { response: 'x' }, expectedRevision: 0 }],
    ['delete_rule', { id: 'one', expectedRevision: 0 }], ['delete_rule', { id: 'missing' }], ['move_rule', { id: 'one', position: 2 }],
    ['update_email_settings', { trustedHosts: ['*.airbnb.com'] }], ['update_email_settings', {}],
    ['test_message', { channel }], ['retry_job', { id: 'missing' }],
  ]) assert.ok((await call(name, args)).error, name + ' ' + JSON.stringify(args));
  assert.deepEqual(await call('list_rules'), before);
  const saved = await call('update_email_settings', { mode: 'warnings', trustedHosts: ['WWW.AIRBNB.COM'], expectedRevision: before.revision });
  assert.deepEqual(saved.email, { ...defaultEmail(), mode: 'warnings', trustedHosts: ['www.airbnb.com'] });
  assert.deepEqual((await call('get_email_settings')).email, saved.email);
  assert.deepEqual(await call('get_status'), { jobs: [], failed: [], checks: [], slack: { missingScopes: ['files:read'] } });
});

test('history scan returns only site totals for email check channels', async () => {
  const { call } = await connect();
  const page = await call('scan_email_history', { channel });
  assert.deepEqual(page, { messages: 3, emails: 2, incomplete: 0, verdicts: { review: 2 },
    flagged: { 'www.airbnb.com': 2, 'plain.example': 1, 'stripe.example': 1 }, trustedButFlagged: {}, hosts: { 'www.airbnb.com': 2, 'stripe.example': 1 }, next: '7.1' });
  assert.ok(!JSON.stringify(page).match(/private|secret/));
  assert.equal((await call('scan_email_history', { channel, latest: page.next })).next, null);
  assert.match((await call('scan_email_history', { channel: 'COTHER' })).error, /do not cover/);
});

test('a delay without a temporary type is refused instead of leaving a permanent reply', async () => {
  const { call } = await connect();
  assert.match((await call('create_rule', { pattern: 'a', response: 'b', delay: 300000 })).error, /temporary/);
  const { id } = (await call('create_rule', { pattern: 'a', response: 'b' })).rule;
  assert.match((await call('update_rule', { id, changes: { delay: 300000 } })).error, /temporary/);
  assert.equal((await call('list_rules')).rules[0].delay, undefined);
  await call('update_rule', { id, changes: { type: 'temporary', delay: 300000 } });
  assert.equal((await call('update_rule', { id, changes: { delay: 600000 } })).rule.delay, 600000);
  assert.equal((await call('test_message', { channel, text: 'a' })).reply.deleteAfterMs, 600000);
  assert.equal((await call('update_rule', { id, changes: { type: 'permanent' } })).rule.type, 'permanent');
});

test('parallel agent edits all apply, while a pinned revision still conflicts', async () => {
  const { call } = await connect();
  const made = await Promise.all(Array.from({ length: 8 }, (_, i) => call('create_rule', { pattern: 'p' + i, response: 'r' })));
  assert.deepEqual(made.filter(r => r.error), []);
  const edits = await Promise.all([...made.slice(0, 4).map(({ rule: { id } }) => call('update_rule', { id, changes: { response: 'new' } })),
    ...made.slice(4, 6).map(({ rule: { id } }) => call('delete_rule', { id })), call('update_email_settings', { mode: 'warnings' })]);
  assert.deepEqual(edits.filter(r => r.error), []);
  const { revision, rules } = await call('list_rules');
  assert.equal(revision, 15);
  assert.equal(rules.length, 6);
  assert.equal(rules.filter(r => r.response === 'new').length, 4);
  const pinned = await Promise.all([1, 2, 3].map(i => call('create_rule', { pattern: 'x' + i, response: 'r', expectedRevision: revision })));
  assert.equal(pinned.filter(r => r.error).length, 2);
});

test('test_message agrees with what the bot does with the text Slack delivers', async () => {
  const { call } = await connect();
  const cases = [
    ['R&D', false, 'ask R&D now', 'ask R&amp;D now', true],
    ['a < b > c', false, 'a < b > c', 'a &lt; b &gt; c', true],
    ['&lt;', false, 'type &lt; here', 'type &amp;lt; here', true],
    ['<@U012ABCDEF>', false, 'hi <@U012ABCDEF> & co', 'hi <@U012ABCDEF> &amp; co', true],
    ['help@example.com', false, 'mail help@example.com', 'mail <mailto:help@example.com|help@example.com>', true],
    ['^help@example\\.com$', true, 'help@example.com', '<mailto:help@example.com|help@example.com>', false],
    ['example.com/a?b=1&c=2', false, 'https://example.com/a?b=1&c=2', '<https://example.com/a?b=1&amp;c=2>', true],
    ['^www', true, 'www.example.com', '<http://www.example.com|www.example.com>', false],
  ];
  for (const [pattern, regex, typed, delivered, expected] of cases) {
    await apiFetch('/admin/api/triggers', 'POST', [{ pattern, regex, response: 'r' }]);
    const result = await call('test_message', { channel, text: typed });
    assert.equal(result.slackText, delivered);
    assert.equal(result.matched, expected, pattern);
    const { triggers, email } = (await apiFetch('/admin/api/config')).data;
    const { rule } = await planMessage({ type: 'message', channel, ts: '2.0', user: 'U1', text: delivered }, { triggers, email });
    assert.equal(!!rule, expected, pattern);
  }
});

test('rules keep order, extra fields and explicit opt-outs, reject invalid and stale edits', async () => {
  const send = (path, method, body, headers) => apiFetch('/admin/api/' + path, method, body, admin, headers);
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

test('hourly cleanup removes week-old records, including failed deliveries, and keeps the rest', async () => {
  const old = Date.now() - 8 * 86400_000, recent = Date.now() - 6 * 86400_000, later = Date.now() + 86400_000;
  const job = (id, status, due) => db.prepare(
    "INSERT INTO jobs (id,event_id,action,channel,payload,due_at,status) VALUES (?,?,'post',?,'{}',?,?)").bind(id, id, channel, due, status);
  const scan = (id, at) => db.prepare(
    "INSERT INTO email_checks (event_id,channel,source_ts,checked_at,verdict,hosts) VALUES (?,?,'1.1',?,'review','[]')").bind(id, channel, at);
  await db.batch([job('done-old', 'done', old), job('failed-old', 'failed', old), job('done-new', 'done', recent),
    job('failed-new', 'failed', recent), job('waiting', 'pending', later), scan('scan-old', old), scan('scan-new', recent)]);
  await scheduled({ scheduledTime: 0 }, { DB: db, SLACK_BOT_TOKEN: 'fake' });
  assert.deepEqual((await db.prepare('SELECT id FROM jobs ORDER BY id').all()).results.map(r => r.id), ['done-new', 'failed-new', 'waiting']);
  assert.deepEqual((await db.prepare('SELECT event_id FROM email_checks').all()).results.map(r => r.event_id), ['scan-new']);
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
