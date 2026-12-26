import { check } from './config.js';
import { linkedHosts, readEmail, scanEmails, strictFailures } from './email.js';
import { isSlackbot } from './messages.js';

// Count the HTTPS sites linked from past forwarded emails. Returns hostnames
// and totals only, never message or email content.
export async function scanHistory(token, { channel, days, latest, limit, trustedHosts }) {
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
  const totals = new Map(), flagged = new Map(), strict = new Map(), verdicts = {};
  const count = (map, host) => map.set(host, (map.get(host) || 0) + 1);
  const sorted = map => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]));
  const result = { messages: page.messages.length, emails: 0, incomplete: 0 };
  const signal = AbortSignal.timeout(15000);
  for (const message of page.messages) {
    for (const file of (message.files || []).slice(0, 2)) {
      const mail = await readEmail(file, { token, slackbot: isSlackbot(message), needBody: true, signal });
      if (!mail) continue;
      result.emails++;
      if (mail.incomplete) result.incomplete++;
      for (const host of linkedHosts(mail)) count(totals, host);
      const report = scanEmails([mail], trustedHosts);
      verdicts[report.verdict] = (verdicts[report.verdict] || 0) + 1;
      for (const host of report.flagged) count(flagged, host);
      for (const host of strictFailures(mail, trustedHosts)) count(strict, host);
    }
  }
  return { ...result, verdicts, flagged: sorted(flagged), trustedButFlagged: sorted(strict), hosts: sorted(totals),
    next: page.has_more ? page.messages.at(-1).ts : null };
}
