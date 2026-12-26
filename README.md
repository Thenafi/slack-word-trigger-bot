# Slack trigger bot

The Cloudflare Worker receives signed Slack message events, matches ordered rules, checks forwarded email links and manages temporary replies. D1 stores the configuration, recent checks and pending jobs. AI agents manage the rules through the MCP server at `/mcp`, and people can use the dashboard at `/admin`. One Cloudflare Cron Trigger handles cleanup every minute.

The earlier Slack Deno migration proposal is historical. The active implementation uses Cloudflare Workers and D1.

## Connect an AI agent (MCP)

The Worker serves MCP over Streamable HTTP at `https://slack-word-trigger-bot.chest.workers.dev/mcp`. Every request needs `Authorization: Bearer <MCP_API_KEY>`. The key is a Worker secret, with a copy in the Git-ignored `.env`. Without a configured key the endpoint rejects everything.

Claude Code, from this directory:

```sh
(. ./.env && claude mcp add --transport http --scope user slack-trigger-bot \
  https://slack-word-trigger-bot.chest.workers.dev/mcp --header "Authorization: Bearer $MCP_API_KEY")
```

Clients configured with JSON, such as Cursor:

```json
{
  "mcpServers": {
    "slack-trigger-bot": {
      "url": "https://slack-word-trigger-bot.chest.workers.dev/mcp",
      "headers": { "Authorization": "Bearer <MCP_API_KEY from .env>" }
    }
  }
}
```

The client must support custom headers. Anyone holding the key can change every rule. To rotate it, which disconnects existing clients immediately:

```sh
(umask 077; printf 'MCP_API_KEY=%s\n' "$(openssl rand -hex 32)" > .env)
npx wrangler secret bulk .env
```

| Tool | Purpose |
| --- | --- |
| `list_rules` | All rules in priority order with IDs and the current revision |
| `create_rule`, `update_rule`, `delete_rule`, `move_rule` | Edit rules. `update_rule` keeps omitted fields. Updates and deletions return the previous contents |
| `test_message` | Show which rule a message or forwarded email would trigger, and whether the email's links would cause a warning. Never posts to Slack |
| `get_email_settings`, `update_email_settings` | Forwarded email link checks |
| `scan_email_history` | Count the sites linked from past forwarded emails to help choose trusted hosts. Returns no email content |
| `get_status`, `retry_job` | Delivery queue, recent checks and retrying a failed delivery |

Changes apply to the next message. Parallel edits are applied one after another. Agents can pass `expectedRevision` to refuse an edit if anything changed since their last read. Slack's `&amp;`, `&lt;` and `&gt;` are decoded before rules are matched, and `test_message` converts typed text to the form Slack delivers.

## Local development

Use Node.js 22.19 or later and the locally installed Wrangler version.

```sh
npm ci
npm run db:local
npm run import:local -- triggers.example.json
npm test
npm run build
```

Use the example import only with a fresh local database. For a private copy of the real rules, put the JSON array in the ignored file `triggers.json` and use `npm run import:local` instead. A new database starts with no keyword rules. The Worker builds without any private files.

Create a Git-ignored `.dev.vars` containing `ADMIN_USERNAME`, `ADMIN_PASSWORD` and `MCP_API_KEY` for local testing. Use test values. Start `npm run dev` and open [the local admin page](http://localhost:8787/admin). To exercise cleanup locally, request [the scheduled handler](http://localhost:8787/__scheduled) while the dev server is running.

The tests run a bundled Worker against Miniflare D1 and mocked Slack endpoints. They cover signatures, trigger priority, email files, dashboard access, the MCP server and its key, duplicate events and the clock at both five and ten minutes. `npm run build` is a dry run.

## Production cutover from KV

Completed on 26 December 2026: 15 rules were copied to the `slack-word-trigger-bot-db` database. The steps below are kept for reference and for new installations. The deployed Worker requires only D1 and its static assets. The old namespace is referenced solely by the import script.

1. Sign in with `npx wrangler login`, confirm the target account with `npx wrangler whoami` and record the current Worker version with `npx wrangler deployments list`. Check `npx wrangler secret list` for `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN` and `MCP_API_KEY`. Preserve existing values. For a new installation set missing secrets with `npx wrangler secret put NAME`.
2. Confirm the bot has `chat:write`, `files:read` and the history scopes appropriate to its channels. Subscribe to the corresponding Slack message events, including `message.channels` for public channels. Reinstall the Slack app after changing scopes and confirm it belongs to every monitored channel. The existing signed POST endpoint can stay in place. [Slack file downloads](https://docs.slack.dev/reference/objects/file-object/) require file access.
3. Create the database with `npx wrangler d1 create slack-word-trigger-bot-db --update-config=false` or use an existing dedicated database. Set `database_id` on the existing `DB` binding to the returned UUID. Do not add a second binding.
4. Pause edits to the old dashboard while copying rules. Run these commands in order.

```sh
npx wrangler d1 migrations apply DB --remote
npm run import:kv
npm test
npm run build
npm run deploy
```

The importer reads the original KV key `triggers`, validates and preserves the ordered rule array, assigns stable IDs to old rules, and enables recipient matching on the existing Castlehost alias rule in #automations unless explicitly disabled. It normalizes the legacy `regular` type to `permanent`. It checks the D1 copy against the source and reads KV again to detect concurrent edits. A second identical import is safe. Different existing D1 rules, including an intentional empty array, block the copy. Missing or invalid KV data stops the operation. The importer never writes to KV. Large imports use a short-lived table to stay within the D1 SQL statement size limit.

`npm run deploy` checks the database ID, imported rules and required secret names before deploying. It preserves Worker variables. After deployment, verify the ordered rules in `/admin` and verify Slack URL verification if the request URL changed. Confirm a real forwarded email appears under **Activity** and a temporary test reply disappears on schedule. [Cron changes can take up to 15 minutes to propagate](https://developers.cloudflare.com/workers/configuration/cron-triggers/). The queue catches up on later runs.

For rollback, restore the recorded Worker version with its original KV binding (`95f7b495-6931-4e72-bd33-8b86322df847`) and remove the scheduled trigger if that version has no scheduled handler. Keep D1 intact. Edits made after cutover are in D1 only. Review outstanding D1 deletions before rolling back since the old code cannot run them.

## Dashboard and rule behavior

- **Trigger rules** supports adding, editing, disabling, removing and reordering rules. Save changes to apply them. The first eligible text match wins. If there is no text match, opted-in rules can match the original email To header. Empty or malformed patterns are rejected. A legacy invalid regex is skipped when matching.
- **Email checks** controls scanning independently. Checks start enabled in #automations (`C04SDEC0UHZ`) only, with an empty trusted host list and a reply for every email. An empty channel list disables scanning. Select **Warnings only** to suppress replies for matched hosts. Turning off checks keeps recipient rules active.
- **Activity** shows pending jobs, failed deliveries with a retry action, and the latest 20 checks from seven days of history. The bot stores check verdicts, channel and message IDs, timestamps and up to 24 destination hostnames. It does not store email bodies, paths or query strings in check history.

| Rule property | Purpose |
| --- | --- |
| `id`, `enabled` | Stable identifier assigned automatically and an optional enabled flag that defaults to true |
| `pattern`, `regex`, `response` | Required match text or case-insensitive regular expression and the Slack reply |
| `channels`, `excludeUsers` | Optional arrays of Slack IDs. An empty rule channel list listens everywhere |
| `triggerOnThreads` | Set false to ignore replies |
| `matchEmailRecipients` | Also match individual original To mailboxes, excluding the sender, CC and quoted text |
| `matchEmailContent` | Also match the subject and visible body text of forwarded emails, including quoted text |
| `targetChannel`, `includeLink` | Send to a different channel and optionally link back to the source |
| `randomAnimalEmoji` | Replace each `{animal}` with a random emoji |
| `type`, `delay` | Use `permanent` or `temporary`. Temporary delays are milliseconds, up to one year |

### Deletion timing

Choose five minutes (`300000` ms), ten minutes (`600000` ms) or a custom delay on individual rules. Email checks have a separate `deleteAfterMs` setting. Zero keeps check replies indefinitely. Existing delays retain their values. The first available minute after the due time performs deletion. A healthy queue normally deletes within one extra minute, including for legacy sub-minute delays.

The Worker acknowledges Slack before doing file I/O, then records replies in D1 and attempts delivery immediately. A successful temporary post changes its job to a deletion using only the returned channel and message timestamp. Only [messages posted by the bot](https://docs.slack.dev/reference/methods/chat.delete/) can be deleted. The original email and user message are left alone. Replies sharing a thread and expiry may be combined.

The scheduler claims up to 12 due jobs at a time. Two-minute leases recover interrupted work. Slack rate limits and transient errors are retried with backoff. After eight failed attempts, an operator can retry from Activity or the `retry_job` tool. Completed job IDs are kept for seven days to suppress Slack retries, and failed deliveries are deleted after the same time. As Slack and D1 cannot commit atomically, an interrupted request after Slack accepts a post but before the timestamp is saved could still produce a duplicate.

### Email files and trusted destinations

The Worker handles Slackbot email shares with empty text, inline metadata, Slack JSON envelopes labeled `text/html`, and RFC 822 files. It can request `files.info` and download a private file only from `https://files.slack.com`. It rejects redirects. Previews, quoted To lines and sender addresses cannot establish recipient matches. Forwarded mail delivered directly to a Slack channel address ending in `@castlehost.slack.com` does not establish a `@castlehost.com` alias.

The checker inspects web links in plain text, HTML destinations and forms. It ignores mail and phone links, inline images and tracking pixels. It never opens a URL from the message. Only exact hosts can match, over `https://` or `http://`. Wildcards, credentials, alternate ports, lookalike domains and other kinds of link require review. When a trusted link carries another web address in its query string, that address must also be trusted or be one of the provider's own app or social pages listed in `src/config.js`. Otherwise the final destination is reported. No links, incomplete reads and oversized files also produce warnings. Limits include 10 files per message, 1 MiB per download and 500 distinct links per file.

Up to 15 sites per message that are not trusted get a second check against Cloudflare's malware-blocking DNS resolver, which answers `0.0.0.0` for known malware and phishing. Only the hostname is sent. A listed site produces a danger warning. An unlisted site is still reported as not trusted, because new phishing sites are often missing from the list.

A host match does not authenticate a sender, guarantee page content or validate a redirect chain. Open the provider directly for sensitive requests. Check results are advisory. The bot cannot block clicks.

The three opt-in presets below were reviewed on 20 December 2026. Select the provider buttons to add hosts, inspect the resulting list, then save. They are a conservative selection of web destinations, independent of sender email domains.

| Provider | Exact hosts | Source |
| --- | --- | --- |
| Airbnb | `www.airbnb.com`, `www.airbnb.es`, `www.airbnb.it`, `www.airbnb.at`, `www.airbnb.co.uk` | [Airbnb link guidance](https://www.airbnb.com/help/article/971) |
| Booking.com | `www.booking.com`, `admin.booking.com`, `account.booking.com`, `partner.booking.com` | [Booking.com partner safety and account links](https://www.booking.com/trust-and-safety/partners.en-gb.html) |
| Vrbo | `www.vrbo.com`, `host.vrbo.com`, `help.vrbo.com`, `accounts.expediagroup.com` | [Vrbo owner account](https://www.vrbo.com/lp/b/owner-account) and [official sign-in change](https://help.vrbo.com/articles/About-the-new-Vrbo-Owner-sign-in-page) |

## Dashboard endpoints

The dashboard uses Basic-authenticated JSON endpoints under `/admin/api`. The original `GET` and `POST /admin/api/triggers` remain available for legacy clients. Agents and integrations should use MCP.
