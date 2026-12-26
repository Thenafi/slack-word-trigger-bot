import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { sameSecret } from './auth.js';
import { check, InputError, PROVIDERS, readConfig, saveConfig } from './config.js';
import { scanHistory } from './history.js';
import { readStatus, retryJob, slackAccess } from './jobs.js';
import { planMessage } from './messages.js';
import { encodeSlack } from './slack-text.js';

const INSTRUCTIONS = `Manage the rules of a live Slack bot. Changes apply to the next Slack message immediately.
Rules are ordered: the first enabled rule that matches a message replies and later rules are ignored, so position matters.
Call list_rules before editing, change only what was asked, and confirm the result with test_message. It never posts to Slack.
A delay needs type temporary.
Channels and users are Slack IDs such as C04SDEC0UHZ or U012ABCDEF. A user mention in a pattern is written <@U012ABCDEF>.`;

const slackIds = z.array(z.string());
const ruleFields = {
  pattern: z.string().describe('Text to find anywhere in the message (case-insensitive), or a regular expression when regex is true. Slack delivers emails as <mailto:a@b.com|a@b.com> and links as <https://b.com>, so do not anchor those with ^ or $'),
  response: z.string().describe('Reply text in Slack mrkdwn. <!here> notifies the channel'),
  regex: z.boolean().optional().describe('Treat pattern as a case-insensitive JavaScript regular expression. Default false'),
  type: z.enum(['permanent', 'temporary']).optional().describe('Temporary replies are deleted after delay. Default permanent'),
  delay: z.number().int().optional().describe('Milliseconds before a temporary reply is deleted. Only valid with type temporary. Deletion runs once a minute, so short delays take up to about a minute longer'),
  channels: slackIds.optional().describe('Channel IDs to listen in. Empty or omitted listens in every channel'),
  excludeUsers: slackIds.optional().describe('User IDs whose messages this rule ignores'),
  triggerOnThreads: z.boolean().optional().describe('Set false to ignore thread replies. Default true'),
  targetChannel: z.string().optional().describe('Post to this channel ID instead of replying in the thread. Use an empty string to reply in the thread'),
  includeLink: z.boolean().optional().describe('With targetChannel, append a link to the original message'),
  matchEmailRecipients: z.boolean().optional().describe('Also match the original To addresses of forwarded emails'),
  matchEmailContent: z.boolean().optional().describe('Also match the subject and body text of forwarded emails'),
  randomAnimalEmoji: z.boolean().optional().describe('Replace each {animal} in the response with a random emoji'),
  enabled: z.boolean().optional().describe('Set false to switch the rule off without deleting it. Default true'),
};
const id = z.string().describe('Rule ID from list_rules');
const position = z.number().int().min(1).describe('1-based position. 1 is checked first');
const expectedRevision = z.number().int().optional()
  .describe('Revision from an earlier read. The change is refused if anything was edited since');

const reads = { readOnlyHint: true, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const overwrites = { ...writes, destructiveHint: true };

async function testLinks(event, email) {
  const { report, replies: [warning] } = await planMessage(event, { triggers: [], email });
  if (!report) return { checked: false, reason: email.enabled ? 'This channel is not scanned.' : 'Link checks are switched off.' };
  return { checked: true, verdict: report.verdict, wouldPost: !!warning, reply: warning?.text ?? null,
    untrusted: report.flagged, dangerous: report.dangerous ?? [] };
}

function createServer(env) {
  const db = env.DB;
  const server = new McpServer({ name: 'slack-word-trigger-bot', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  const tool = (name, description, input, annotations, run) => server.registerTool(
    name, { description, inputSchema: z.strictObject(input), annotations }, async args => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await run(args), null, 2) }] };
      } catch (error) {
        if (!(error instanceof InputError)) console.error('MCP tool failed', name, error.name);
        const text = error instanceof InputError ? error.message : 'Could not access bot configuration.';
        return { isError: true, content: [{ type: 'text', text }] };
      }
    });

  const find = (rules, ruleId) => {
    const index = rules.findIndex(rule => rule.id === ruleId);
    check(index >= 0, 'Rule not found. Call list_rules for current IDs.', 404);
    return index;
  };
  const show = (rules, index) => ({ position: index + 1, ...rules[index] });
  const load = async expected => {
    const config = await readConfig(db);
    check(expected === undefined || expected === config.revision,
      'Configuration is now at revision ' + config.revision + '. Read it again before saving.', 412);
    return config;
  };
  // Agents often send edits in parallel. Reapply this edit to the newer
  // configuration on a conflict, unless the caller pinned a revision.
  const edit = async (expected, apply) => {
    for (let attempt = 1; ; attempt++) {
      const config = await load(expected);
      const { changes, result } = apply(config);
      try {
        const saved = await saveConfig(db, config.revision, changes);
        return { revision: saved.revision, ...result(saved) };
      } catch (error) {
        if (!(error instanceof InputError) || error.status !== 409 || expected !== undefined || attempt === 20) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.random() * 50));
      }
    }
  };
  const checkDelay = (supplied, rule) => check(supplied.delay === undefined || rule.type === 'temporary',
    'delay only applies to temporary replies. Also set type to temporary, or leave delay out.');
  const place = (rules, rule, at) => {
    check(at <= rules.length + 1, 'Position must be between 1 and ' + (rules.length + 1) + '.');
    rules.splice(at - 1, 0, rule);
  };

  tool('list_rules', 'List every trigger rule in priority order, with its ID, position and the current revision.', {}, reads,
    async () => {
      const { revision, triggers } = await load();
      return { revision, rules: triggers.map((_, i) => show(triggers, i)) };
    });

  tool('create_rule', 'Add a trigger rule. It goes last, the lowest priority, unless position is given.',
    { ...ruleFields, position: position.optional(), expectedRevision }, writes,
    async ({ position: at, expectedRevision: expected, ...rule }) => {
      checkDelay(rule, rule);
      return edit(expected, ({ triggers }) => {
        const index = (at ?? triggers.length + 1) - 1;
        place(triggers, rule, index + 1);
        return { changes: { triggers }, result: saved => ({ rule: show(saved.triggers, index) }) };
      });
    });

  tool('update_rule', 'Change fields of one rule. Omitted fields keep their values and supplied lists replace the old list.',
    { id, changes: z.strictObject(ruleFields).partial(), expectedRevision }, overwrites,
    async ({ id: ruleId, changes, expectedRevision: expected }) => {
      check(Object.keys(changes).length, 'Supply at least one field to change.');
      return edit(expected, ({ triggers }) => {
        const index = find(triggers, ruleId);
        const before = show(triggers, index);
        triggers[index] = { ...triggers[index], ...changes };
        checkDelay(changes, triggers[index]);
        return { changes: { triggers }, result: saved => ({ before, rule: show(saved.triggers, index) }) };
      });
    });

  tool('move_rule', 'Move a rule to another position to change its priority.', { id, position, expectedRevision }, writes,
    ({ id: ruleId, position: at, expectedRevision: expected }) => edit(expected, ({ triggers }) => {
      const [rule] = triggers.splice(find(triggers, ruleId), 1);
      place(triggers, rule, at);
      return { changes: { triggers }, result: saved => ({
        order: saved.triggers.map((item, i) => ({ position: i + 1, id: item.id, pattern: item.pattern })) }) };
    }));

  tool('delete_rule', 'Permanently delete a rule and return its contents. To pause a rule, use update_rule with enabled false.',
    { id, expectedRevision }, overwrites,
    ({ id: ruleId, expectedRevision: expected }) => edit(expected, ({ triggers }) => {
      const index = find(triggers, ruleId);
      const deleted = show(triggers, index);
      triggers.splice(index, 1);
      return { changes: { triggers }, result: () => ({ deleted }) };
    }));

  tool('test_message', 'Show which rule a message or forwarded email would trigger and the reply it would produce. With an email body it also shows whether the link check would post a warning. Nothing is sent to Slack and no link is opened.', {
    channel: z.string().describe('Channel ID the message is posted in'),
    text: z.string().optional().describe('Message text as a person types it. It is converted to the form Slack delivers before matching'),
    user: z.string().optional().describe('User ID of the author, to test excludeUsers'),
    isThreadReply: z.boolean().optional(),
    emailTo: z.string().optional().describe('Test a forwarded email with this original To address instead of message text'),
    emailSubject: z.string().optional().describe('Subject of the forwarded email'),
    emailBody: z.string().optional().describe('Plain text body of the forwarded email. Its links are checked'),
    emailHtml: z.string().optional().describe('HTML body of the forwarded email. Use it to check links behind buttons and images'),
  }, { ...reads, openWorldHint: true }, async ({ channel, text, user, isThreadReply, emailTo, emailSubject, emailBody, emailHtml }) => {
    const isEmail = [emailTo, emailSubject, emailBody, emailHtml].some(value => value !== undefined);
    check((text !== undefined) !== isEmail, 'Supply either text or the email fields.');
    const config = await load();
    const slackText = text === undefined ? undefined : encodeSlack(text);
    const received = slackText === text ? {} : { slackText };
    const event = { type: 'message', channel, ts: '2.0', ...(isThreadReply && { thread_ts: '1.0' }),
      ...(!isEmail ? { text: slackText, user } : { text: '', user: 'USLACKBOT',
        files: [{ mimetype: 'text/html', content: JSON.stringify({ To: emailTo, subject: emailSubject,
          'body-plain': emailBody, 'body-html': emailHtml }) }] }) };
    // Inline content and a missing token keep this free of Slack requests. The
    // link check runs separately so its warning is not merged into the reply.
    const { rule, replies } = await planMessage(event, { ...config, email: { ...config.email, enabled: false } });
    const links = emailBody || emailHtml ? { linkCheck: await testLinks(event, config.email) } : {};
    if (!rule) return { matched: false, ...received, ...links };
    const [reply] = replies;
    return { matched: true, ...received, rule: { position: config.triggers.indexOf(rule) + 1, id: rule.id, pattern: rule.pattern },
      reply: { channel: reply.channel, inThread: !!reply.thread_ts, text: reply.text, deleteAfterMs: reply.delay || null }, ...links };
  });

  tool('get_email_settings', 'Read the forwarded email link check settings and the optional provider host lists.', {}, reads,
    async () => {
      const { revision, email } = await load();
      return { revision, email, providerHosts: PROVIDERS };
    });

  tool('update_email_settings', 'Change the forwarded email link checks. Omitted fields keep their values and supplied lists replace the old list.', {
    enabled: z.boolean().optional(),
    channels: slackIds.optional().describe('Channel IDs to scan. An empty list scans nothing'),
    mode: z.enum(['all', 'warnings']).optional().describe('Reply to every email, or only when a link needs review'),
    trustedHosts: z.array(z.string()).optional().describe('Exact hostnames such as www.airbnb.com, without wildcards'),
    deleteAfterMs: z.number().int().optional().describe('Milliseconds before the check reply is deleted. 0 keeps it'),
    expectedRevision,
  }, overwrites, async ({ expectedRevision: expected, ...changes }) => {
    check(Object.keys(changes).length, 'Supply at least one setting to change.');
    return edit(expected, ({ email }) => ({ changes: { email: { ...email, ...changes } },
      result: saved => ({ before: email, email: saved.email }) }));
  });

  tool('scan_email_history', 'Count the sites linked from past forwarded emails, to help choose trusted hosts. Also shows how those emails score against the current trusted list and which sites would be flagged. Returns hostnames and totals, never email content. Read one page per call and pass next as latest until next is null.', {
    channel: z.string().describe('Channel ID. Must be one of the email check channels'),
    days: z.number().int().min(1).max(365).optional().describe('How far back to read. Default 60'),
    latest: z.string().optional().describe('Only read messages before this Slack timestamp'),
    limit: z.number().int().min(1).max(15).optional().describe('Messages per page. Default 10'),
  }, { ...reads, openWorldHint: true }, async ({ channel, days = 60, latest, limit = 10 }) => {
    const { email } = await load();
    check(email.channels.includes(channel), 'Email checks do not cover this channel.');
    return scanHistory(env.SLACK_BOT_TOKEN, { channel, days, latest, limit, trustedHosts: email.trustedHosts });
  });

  tool('get_status', 'Show queued and failed Slack deliveries, the latest email checks and any Slack permissions the bot is missing.', {},
    { ...reads, openWorldHint: true }, async () => ({ ...await readStatus(db), slack: await slackAccess(env.SLACK_BOT_TOKEN) }));

  tool('retry_job', 'Retry one failed Slack delivery from get_status. This can post or delete a Slack message.',
    { id: z.string().describe('Failed job ID from get_status') }, { ...writes, openWorldHint: true },
    ({ id: jobId }) => retryJob(db, jobId));

  return server;
}

export async function mcp(request, env) {
  const headers = { 'Cache-Control': 'no-store' };
  const token = request.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  // A missing secret must close the endpoint, never open it.
  if (!env.MCP_API_KEY || !token || !await sameSecret(token, env.MCP_API_KEY)) {
    return Response.json({ error: 'Missing or invalid MCP key.' },
      { status: 401, headers: { ...headers, 'WWW-Authenticate': 'Bearer realm="mcp"' } });
  }
  // Stateless server: there is no event stream to open or session to delete.
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { ...headers, Allow: 'POST' } });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await createServer(env).connect(transport);
  return transport.handleRequest(request);
}
