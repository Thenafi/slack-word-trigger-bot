import { ALIAS_PATTERN, readConfig } from './config.js';
import { lookupHosts } from './dns.js';
import { emailText, readEmail, scanEmails, checkMessage, emailType } from './email.js';
import { enqueue, runJobs } from './jobs.js';
import { decodeSlack } from './slack-text.js';

const animals = ['🦎','🐸','🦊','🐼','🐨','🦁','🐯','🐻','🐙','🦑','🦈','🐬','🐳','🦩','🦜',
  '🦚','🦋','🐝','🐞','🦂','🐢','🐍','🦕','🦖','🐊','🦧','🦥','🦦','🦔','🐿️'];

export function isSlackbot(event) {
  return event.user === 'USLACKBOT' || event.bot_id === 'B01' || event.bot_id === 'B07MBEX645D';
}

function matches(rule, value) {
  if (!rule.pattern || !value) return false;
  if (!rule.regex) return value.toLowerCase().includes(rule.pattern.toLowerCase());
  try { return new RegExp(rule.pattern, 'i').test(value); }
  catch { return false; }
}

function triggerReply(rule, event) {
  let text = rule.response;
  if (rule.randomAnimalEmoji) text = text.replaceAll('{animal}', () => animals[Math.floor(Math.random() * animals.length)]);
  if (rule.targetChannel && rule.includeLink) {
    const link = 'https://slack.com/archives/' + event.channel + '/p' + event.ts.replace('.', '');
    text += '\n\n<' + link + '|View original message>';
  }
  return {
    kind: 'rule', channel: rule.targetChannel || event.channel, text,
    thread_ts: rule.targetChannel ? undefined : event.thread_ts || event.ts,
    delay: rule.type === 'temporary' ? rule.delay || 5000 : 0,
  };
}

export async function planMessage(event, { triggers, email }, token, lookup = lookupHosts) {
  const files = Array.isArray(event.files) ? event.files : [];
  const slackbot = isSlackbot(event);
  const text = event.bot_id || (slackbot && files.length) ? '' : decodeSlack(event.text || '');
  const eligible = triggers.filter(rule => rule.enabled !== false && !rule.excludeUsers?.includes(event.user) &&
    !(event.thread_ts && event.thread_ts !== event.ts && rule.triggerOnThreads === false) &&
    (!rule.channels?.length || rule.channels.includes(event.channel)));
  let rule = text && eligible.find(item => matches(item, text));
  const scan = email.enabled && email.channels.includes(event.channel);
  const emailRules = eligible.filter(item => item.matchEmailRecipients || item.matchEmailContent);
  let report;
  if (files.length && (scan || (!rule && emailRules.length))) {
    const signal = AbortSignal.timeout(9000);
    const needBody = scan || (!rule && emailRules.some(item => item.matchEmailContent));
    const emails = [];
    // Bound subrequests and concurrency on large file shares. Never report a
    // partial inspection as a complete match.
    for (let i = 0; i < Math.min(files.length, 10); i += 2) {
      const batch = await Promise.all(files.slice(i, i + 2).map(file =>
        readEmail(file, { token, slackbot, needBody, signal })));
      emails.push(...batch.filter(Boolean));
    }
    if (files.length > 10 && (slackbot || emails.length)) {
      emails.push({ incomplete: true, addresses: [], subjects: [], plain: [], html: [] });
    }
    if (!rule) {
      const recipients = emails.flatMap(mail => [...mail.addresses]);
      const contents = emailRules.some(item => item.matchEmailContent) ? emails.map(emailText) : [];
      rule = emailRules.find(item => (item.matchEmailContent && contents.some(content => matches(item, content))) ||
        (item.matchEmailRecipients && recipients.some(address => {
        // The legacy pattern has no end anchor. Reject lookalike suffixes on
        // actual recipients without changing ordinary message text matching.
        if (item.pattern === ALIAS_PATTERN && !/@castlehost\.com$/i.test(address)) return false;
        return matches(item, address);
      })));
    }
    if (scan && emails.length) report = scanEmails(emails, email.trustedHosts);
    if (report?.flagged.length) {
      // Second check, for sites that are not on the trusted list.
      const { dangerous, complete } = await lookup(report.flagged);
      report.dnsComplete = complete;
      if (dangerous.length) {
        report.verdict = 'dangerous';
        report.dangerous = dangerous;
        report.hosts = [...new Set([...dangerous, ...report.hosts])];
      }
    }
  }
  const replies = rule ? [triggerReply(rule, event)] : [];
  if (report && (email.mode === 'all' || report.verdict !== 'matched')) {
    const text = checkMessage(report);
    const regular = replies[0];
    if (regular?.thread_ts && regular.delay === email.deleteAfterMs && regular.text.length + text.length < 39990) {
      regular.text += '\n\n' + text;
    } else {
      replies.push({ kind: 'check', channel: event.channel, thread_ts: event.thread_ts || event.ts,
        text, delay: email.deleteAfterMs });
    }
  }
  return { replies, report, rule };
}

export async function processMessage(event, env, eventId) {
  if (event.type !== 'message' || !event.channel || !event.ts ||
    ['message_changed', 'message_deleted', 'message_replied'].includes(event.subtype)) return;
  // Ignore bot text (including our own replies). Other integrations can still
  // forward explicitly typed email files, without treating arbitrary JSON as mail.
  if (event.bot_id && !isSlackbot(event) && !event.files?.some(file => emailType(file, false))) return;
  if (!event.text && !event.files?.length) return;
  const config = await readConfig(env.DB);
  const { replies, report } = await planMessage(event, config, env.SLACK_BOT_TOKEN);
  if (!replies.length && !report) return;
  const key = eventId || event.channel + ':' + event.ts;
  await enqueue(env.DB, key, event, replies, report);
  if (replies.length) await runJobs(env, key);
}
