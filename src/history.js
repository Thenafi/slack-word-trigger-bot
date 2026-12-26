import { check } from './config.js';
import { linkedHosts, readEmail } from './email.js';
import { isSlackbot } from './messages.js';

// Count the HTTPS sites linked from past forwarded emails. Returns hostnames
// and totals only, never message or email content.
export async function scanHistory(token, { channel, days, latest, limit }) {
  const url = new URL('https://slack.com/api/conversations.history');
  const oldest = String(Math.floor(Date.now() / 1000) - days * 86400);
  for (const [name, value] of Object.entries({ channel, oldest, latest, limit })) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  check(response.status !== 429, 'Slack rate limit reached. Try again in a minute.', 429);
  const page = await response.json();
  check(page.ok, 'Slack refused the history request: ' + page.error, 502);
  const totals = new Map();
  const result = { messages: page.messages.length, emails: 0, incomplete: 0 };
  const signal = AbortSignal.timeout(15000);
  for (const message of page.messages) {
    for (const file of (message.files || []).slice(0, 2)) {
      const mail = await readEmail(file, { token, slackbot: isSlackbot(message), needBody: true, signal });
      if (!mail) continue;
      result.emails++;
      if (mail.incomplete) result.incomplete++;
      for (const host of linkedHosts(mail)) totals.set(host, (totals.get(host) || 0) + 1);
    }
  }
  return { ...result, hosts: Object.fromEntries([...totals].sort((a, b) => b[1] - a[1])),
    next: page.has_more ? page.messages.at(-1).ts : null };
}
