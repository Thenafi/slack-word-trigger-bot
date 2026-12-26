import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRules, defaultEmail, ALIAS_PATTERN, AUTOMATIONS_CHANNEL, PROVIDERS } from '../src/config.js';
import { readEmail, scanEmails, toAddresses } from '../src/email.js';
import { lookupHosts } from '../src/dns.js';
import { planMessage, processMessage } from '../src/messages.js';

const alias = { pattern: ALIAS_PATTERN, regex: true, response: 'Correct alias', channels: [AUTOMATIONS_CHANNEL] };
const base = { type: 'message', user: 'USLACKBOT', bot_id: 'B07MBEX645D', text: '', ts: '105.02', channel: AUTOMATIONS_CHANNEL };
const envelope = (headers = {}) => ({ mimetype: 'text/html', content: JSON.stringify({
  To: 'forward@castlehost.slack.com', 'body-plain': 'See https://www.airbnb.com/rooms/1', ...headers,
}) });
const clean = async () => ({ dangerous: [], complete: true });
const plan = (files, settings = {}, rules = [alias], event = {}, lookup = clean) => planMessage(
  { ...base, files, ...event }, { triggers: normalizeRules(rules), email: { ...defaultEmail(), ...settings } }, 'mock', lookup);
const hosts = Object.values(PROVIDERS).flat();

test('legacy alias compatibility is independent of order and honors opt-out', () => {
  const rules = normalizeRules([
    { ...alias, channels: ['OTHER'] }, alias, { ...alias, matchEmailRecipients: false },
  ], { importing: true });
  assert.deepEqual(rules.map(r => r.matchEmailRecipients), [undefined, true, false]);
  assert.equal(rules[1].id, 'legacy-2');
  assert.equal(normalizeRules([{ ...alias, type: 'regular' }])[0].type, 'permanent');
  assert.equal(normalizeRules([]).length, 0);
});

test('To is parsed as mailboxes, with quoted names and Slack objects', () => {
  assert.deepEqual(toAddresses({ headers: { To: [
    '"Last, First" <test@example.org>, Another <a001@castlehost.com>',
    { original: 'Team <a002@castlehost.com>' }, { address: 'a003@castlehost.com' },
  ] } }), ['test@example.org', 'a001@castlehost.com', 'a002@castlehost.com', 'a003@castlehost.com']);
});

test('a genuine alias can trigger with empty Slack text, even when checks are disabled', async () => {
  const files = [envelope({ To: 'Support <A007@CastleHost.com>' })];
  const { replies, report } = await plan(files, { enabled: false });
  assert.equal(report, undefined);
  assert.deepEqual(replies.map(r => r.text), ['Correct alias']);
  assert.equal((await plan(files, { enabled: false }, [{ ...alias, matchEmailRecipients: false }])).replies.length, 0);
  const combined = await plan(files);
  assert.equal(combined.replies.length, 1);
  assert.match(combined.replies[0].text, /Correct alias[\s\S]+Email link check/);
  const separate = await plan(files, { deleteAfterMs: 600000 });
  assert.deepEqual(separate.replies.map(r => r.delay), [0, 600000]);
});

test('never treats sender, display name, CC, quoted To, channel address or domain lookalike as the alias', async () => {
  for (const To of ['automations@castlehost.slack.com', 'a1@castlehost.co',
    '"a1@castlehost.com" <test@example.com>', 'a1@castlehost.com.unrelated.test']) {
    const file = envelope({ from: 'team@castlehost.com', Cc: 'a1@castlehost.com', To,
      'body-plain': 'Forwarded below\nTo: a44@castlehost.com' });
    const { replies } = await plan([file], { enabled: false });
    assert.equal(replies.length, 0);
  }
});

test('defaults flag every #automations email and leave other channels alone', async () => {
  assert.deepEqual(defaultEmail().trustedHosts, []);
  assert.equal((await plan([envelope()])).report.verdict, 'review');
  const noLinks = await plan([envelope({ 'body-plain': 'Please call reception' })]);
  assert.equal(noLinks.report.verdict, 'no_links');
  assert.equal(noLinks.replies.length, 1);
  for (const email of [{ enabled: false }, { channels: [] }, { channels: ['OTHER'] }]) {
    assert.equal((await plan([envelope()], email)).report, undefined);
  }
  assert.equal((await plan([envelope()], {}, [], { channel: 'OTHER' })).replies.length, 0);
  assert.equal((await plan([{ filetype: 'png', mimetype: 'image/png', id: 'F' }])).replies.length, 0);
});

test('optional provider lists approve only exact HTTPS link targets, with a separate warnings-only mode', async () => {
  for (const host of hosts) {
    const result = await plan([envelope({ 'body-plain': 'See https://' + host + '/a?token=private' })],
      { trustedHosts: hosts, mode: 'warnings' });
    assert.equal(result.report.verdict, 'matched', host);
    assert.equal(result.replies.length, 0);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  const result = await plan([envelope({
    'body-html': '<a href="https://admin.booking.com/res?x=1&amp;q=2">Booking.com</a>' +
      '<img src="https://images.invalid/pixel"><a href="mailto:abc@test.com">Email</a>',
  })], { trustedHosts: hosts });
  assert.equal(result.report.verdict, 'matched');
  assert.match(result.replies[0].text, /does not verify the sender/);
});

test('checks actual href, mixed destinations, forms, credentials, insecure schemes and redirect wrappers', async () => {
  for (const href of [
    'https://www.airbnb.com.example.org/path', 'https://www.airbnb.com@other.example/',
    'https://other.example@www.airbnb.com/', 'https://account.booking.com:8443/path',
    'https://fake.vrbo.com/', 'http://fake.vrbo.com/', 'http://user@www.airbnb.com/', 'http://www.airbnb.com:8080/', '//www.vrbo.com/',
    'https://www.vrbo.com/path?next=https%3A%2F%2Fother.example', 'javascript:void(0)',
    'data:text/plain,hello', '/relative/path', 'https://evil&#46;example',
  ]) {
    const result = await plan([envelope({ 'body-html': '<a href="' + href + '">https://www.airbnb.com</a>' })],
      { trustedHosts: hosts, mode: 'warnings' });
    assert.equal(result.report.verdict, 'review', href);
    assert.equal(result.replies.length, 1);
    assert.ok(!result.replies[0].text.includes('https://'));
  }
  assert.equal((await plan([envelope({ 'body-html': '<form action="https://example.com/post"></form>' })],
    { trustedHosts: hosts })).report.verdict, 'review');
});

test('file metadata can supply To and the private Slack download can supply the body', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    urls.push(url.hostname);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Bearer mock');
    if (url.pathname === '/api/files.info') return Response.json({ ok: true, file: {
      filetype: 'email', to: [{ address: 'a999@castlehost.com' }], url_private: 'https://files.slack.com/test',
    } });
    return Response.json({ To: 'forward@castlehost.slack.com', 'body-html': '<a href="https://unsupported.test/">View</a>' });
  });
  const { replies, report } = await plan([{ id: 'F1', file_access: 'check_file_info' }]);
  assert.deepEqual(urls, ['slack.com', 'files.slack.com']);
  assert.match(replies[0].text, /Correct alias/);
  assert.deepEqual(report.flagged, ['unsupported.test']);
});

test('external files, redirects, unreadable and oversized emails cannot get a positive result', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(String(url));
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://outside.test' } });
  });
  assert.equal((await plan([{ filetype: 'remote', mimetype: 'text/html', is_external: true }])).report, undefined);
  for (const url of ['https://outside.test/file', 'https://user@files.slack.com/file', 'https://files.slack.com/file']) {
    const failed = await plan([envelope(), { filetype: 'email', url_private: url }], { trustedHosts: hosts });
    assert.equal(failed.report.verdict, 'incomplete');
  }
  assert.equal((await plan([{ filetype: 'email', size: 2000000, url_private: 'https://files.slack.com/file' }])).report.verdict, 'incomplete');
  assert.equal((await plan([{ filetype: 'email', content: '{unreadable' }])).report.verdict, 'incomplete');
  assert.deepEqual(requests, ['https://files.slack.com/file']);
});

test('RFC822 email headers and plain body are parsed', async () => {
  const mail = await readEmail({ mimetype: 'message/rfc822', content: [
    'From: Test <other@example.org>', 'To: Team <team@castlehost.com>',
    'Content-Type: text/plain; charset=utf-8', '', 'https://www.vrbo.com/a',
  ].join('\r\n') }, { scan: true });
  assert.deepEqual([...mail.addresses], ['team@castlehost.com']);
  assert.equal(scanEmails([mail], hosts).verdict, 'matched');
});

test('text priority, user and thread filters, and emoji replacement survive cross-channel links', async () => {
  const event = { user: 'U1', bot_id: undefined, text: 'HeLLo', thread_ts: '1.1' };
  const rule = { pattern: 'hello', response: 'wrong' };
  const rules = [
    { ...rule, enabled: false }, { ...rule, excludeUsers: ['U1'] }, { ...rule, triggerOnThreads: false },
    { ...rule, channels: ['OTHER'] }, { ...rule, response: '{animal} hi', targetChannel: 'CTEST',
      includeLink: true, randomAnimalEmoji: true }, rule,
  ];
  const { replies } = await plan([], {}, rules, event);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].channel, 'CTEST');
  assert.equal(replies[0].thread_ts, undefined);
  assert.ok(!replies[0].text.includes('{animal}'));
  assert.match(replies[0].text, /p10502\|View original message/);
  assert.equal((await plan([], {}, [rule], event)).replies[0].thread_ts, '1.1');
  const safe = await planMessage({ ...base, ...event }, { triggers: [{ ...rule, regex: true, pattern: '[' }, rule], email: defaultEmail() });
  assert.equal(safe.replies.length, 1);
  await processMessage({ ...base, bot_id: 'BOTHER', user: 'UOTHER', text: 'hello' }, {});
});

test('a benign metadata preview cannot hide an unapproved full HTML target', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    To: 'ops@example.com', 'body-html': '<a href="https://unknown.example/link">Book now</a>',
  }));
  const file = { id: 'F', filetype: 'email', to: 'ops@example.com', plain_text: 'https://www.vrbo.com/',
    url_private_download: 'https://files.slack.com/email' };
  const { report } = await plan([file], { trustedHosts: hosts });
  assert.equal(report.verdict, 'review');
  assert.deepEqual(report.flagged, ['unknown.example']);
  assert.equal((await plan([{ ...file, id: undefined, content: 'To: a44@castlehost.com\n\nQuoted message' }],
    { enabled: false })).replies.length, 0);
});

test('opted-in rules match the subject and visible body of a forwarded email, and others do not', async () => {
  const marker = { pattern: 'markercode', response: 'Skip', matchEmailContent: true };
  const off = { enabled: false };
  const texts = async (file, rules = [marker]) => (await plan([file], off, rules)).replies.map(r => r.text);
  assert.deepEqual(await texts(envelope({ 'body-plain': 'From: a@example.com\n\nmarkercode\n\nhello' })), ['Skip']);
  assert.deepEqual(await texts(envelope({ subject: 'FW: MarkerCode' })), ['Skip']);
  const html = body => envelope({ 'body-plain': '', 'body-html': body });
  assert.deepEqual(await texts(html('<div>marker<b>code</b></div>')), ['Skip']);
  assert.deepEqual(await texts(html('<style>.markercode{}</style><a href="https://x.example/markercode">Hi</a>')), []);
  assert.deepEqual(await texts(envelope({ 'body-plain': 'markercode' }), [{ ...marker, matchEmailContent: false, matchEmailRecipients: true }]), []);
  assert.deepEqual(await texts(envelope({ To: 'markercode@example.com' })), []);
  assert.deepEqual(await texts(envelope({ To: 'a1@castlehost.com', 'body-plain': 'markercode' }), [alias, marker]), ['Correct alias']);
});

test('sites outside the trusted list get a DNS check that warns but never approves', async () => {
  const asked = [];
  const mail = envelope({ 'body-plain': 'https://www.airbnb.com/a https://new.example/x https://bad.example/y' });
  const check = result => plan([mail], { trustedHosts: ['www.airbnb.com'], mode: 'warnings' }, [], {}, async list => (asked.push(...list), result));
  const danger = await check({ dangerous: ['bad.example'], complete: true });
  assert.deepEqual(asked.sort(), ['bad.example', 'new.example']);
  assert.equal(danger.report.verdict, 'dangerous');
  assert.equal(danger.report.hosts[0], 'bad.example');
  assert.match(danger.replies[0].text, /DANGER[\s\S]+bad\[\.\]example/);
  assert.ok(!danger.replies[0].text.includes('new[.]example'));
  const unlisted = await check({ dangerous: [], complete: true });
  assert.equal(unlisted.report.verdict, 'review');
  assert.match(unlisted.replies[0].text, /does not prove it is safe/);
  assert.match((await check({ dangerous: [], complete: false })).replies[0].text, /could not be completed/);
  const trusted = await plan([envelope()], { trustedHosts: ['www.airbnb.com'] }, [], {}, async () => assert.fail('no lookup expected'));
  assert.equal(trusted.report.verdict, 'matched');
});

test('DNS lookups send only hostnames, are capped and report failures as incomplete', async t => {
  let calls = [], reply = () => Response.json({ Status: 0, Answer: [{ data: '192.0.2.1' }] });
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push([url, init]); return reply(url.searchParams.get('name')); });
  assert.deepEqual(await lookupHosts(['a.example', 'b.example']), { dangerous: [], complete: true });
  assert.ok(calls.every(([url, init]) => url.hostname === 'security.cloudflare-dns.com' && !init.headers.Authorization));
  reply = name => Response.json({ Status: 0, Answer: [{ data: name === 'b.example' ? '0.0.0.0' : '192.0.2.1' }] });
  assert.deepEqual(await lookupHosts(['a.example', 'b.example']), { dangerous: ['b.example'], complete: true });
  reply = () => Response.json({ Status: 3 });
  assert.equal((await lookupHosts(['gone.example'])).complete, true);
  for (const failure of [() => new Response('', { status: 503 }), () => Response.json({ Status: 2 }), () => { throw new Error('down'); }]) {
    reply = failure;
    assert.deepEqual(await lookupHosts(['a.example']), { dangerous: [], complete: false });
  }
  calls = [];
  reply = () => Response.json({ Status: 0 });
  assert.equal((await lookupHosts(Array.from({ length: 20 }, (_, i) => 'h' + i + '.example'))).complete, false);
  assert.equal(calls.length, 15);
  assert.deepEqual(await lookupHosts(['invalid destination', '192.0.2.1']), { dangerous: [], complete: false });
});

test('forwarding links on a trusted site pass only when their destination does', async () => {
  const check = async link => (await plan([envelope({ 'body-plain': '', 'body-html': '<a href="' + link.replaceAll('&', '&amp;') + '">x</a>' })],
    { trustedHosts: ['www.airbnb.com', 'www.vrbo.com'] })).report;
  const via = target => 'https://www.airbnb.com/interstitial?c=.pi80.x&r=' + encodeURIComponent(target);
  for (const target of ['https://airbnb.sng.link/A6f9up/qh0lc?_dl=airbnb://s/homes&_smtype=3', 'https://www.instagram.com/airbnb',
    'https://www.tiktok.com/@airbnb', 'https://www.youtube.com/@airbnb', 'https://twitter.com/Airbnb', 'https://www.vrbo.com/x', 'http://www.vrbo.com', via('https://www.vrbo.com/')]) {
    assert.equal((await check(via(target))).verdict, 'matched', target);
  }
  for (const [target, host] of [['https://evil.example/login', 'evil.example'], ['//evil.example', 'evil.example'],
    ['http://evil.example', 'evil.example'], ['http://www.instagram.com/airbnb', 'www.instagram.com'], ['https://www.instagram.com/airbnb.help', 'www.instagram.com'],
    ['https://www.instagram.com/airbnb/../evil', 'www.instagram.com'], ['https://user@www.vrbo.com', 'www.vrbo.com'],
    ['https://sng.link/x', 'sng.link'], ['https://airbnb.sng.link.evil.example', 'evil.example'],
    ['https://airbnb.sng.link/x?u=https://evil.example', 'evil.example'], [via('https://evil.example'), 'evil.example']]) {
    const report = await check(via(target));
    assert.equal(report.verdict, 'review', target);
    assert.ok(report.flagged[0].endsWith(host), target + ' ' + report.flagged);
  }
});

test('trusted sites pass when named in a sentence or linked over http, while others do not', async () => {
  const check = async (text, html = '') => (await plan([envelope({ 'body-plain': text, 'body-html': html })], { trustedHosts: ['booking.com'] })).report;
  assert.equal((await check('Your Booking.com reservation is confirmed')).verdict, 'matched');
  assert.equal((await check('', '<p>Your <b>Booking.com</b> stay</p>')).verdict, 'matched');
  assert.equal((await check('http://booking.com/x', '<a href="http://booking.com/">x</a>')).verdict, 'matched');
  for (const text of ['http://evil-site.net/x', 'http://booking.com.evil-site.net', 'See Booking.com.evil-site.net', 'Go to evil-site.net', 'booking.com:8443/x']) {
    assert.notEqual((await check(text)).verdict, 'matched', text);
  }
  assert.equal((await check('', '<a href="booking.com">x</a>')).verdict, 'review');
});
