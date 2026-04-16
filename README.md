# Slack Word Trigger Bot

A powerful Slack bot hosted on **Cloudflare Workers** that monitors messages and responds based on keywords or regex patterns. Features a web-based Admin UI for real-time rule management without re-deploying.

## Features

-   **Admin Dashboard**: Manage your triggers via a secure web interface at `/admin`.
-   **Dynamic Updates**: Triggers are stored in **Cloudflare KV**, allowing instant updates without code changes.
-   **Keyword & Regex Triggers**: Match messages using simple strings or complex regular expressions.
-   **Temporary Messages**: Automatically delete bot responses after a configurable delay.
-   **Channel Scoping**: Limit triggers to specific channels or groups.
-   **Secure**: Implements Slack request signature verification and Basic Auth for admin access.
-   **Serverless**: Runs on Cloudflare Workers for high performance and low cost.

## Project Structure

-   `src/index.js`: Main worker logic including the Admin UI and Slack event handling.
-   `triggers.json`: Initial seed triggers (fallback for new databases).
-   `wrangler.jsonc`: Cloudflare Worker and KV binding configuration.

## Setup Instructions

### 1. Create a Slack App
1.  Go to [api.slack.com/apps](https://api.slack.com/apps) and create a new app.
2.  **OAuth & Permissions**: Add `chat:write`, `channels:history`, `groups:history`, `im:history`, and `mpim:history` scopes.
3.  **Event Subscriptions**: Enable events and subscribe to `message.channels`, `message.groups`, `message.im`, and `message.mpim`.
4.  **Install App**: Install to your workspace and copy the **Bot User OAuth Token**.
5.  **Signing Secret**: Copy the **Signing Secret** from the Basic Information page.

### 2. Configure Cloudflare Resources

#### Create KV Namespaces
Run the following commands to create your production and preview databases:
```bash
npx wrangler kv namespace create TRIGGERS_KV
npx wrangler kv namespace create TRIGGERS_KV --preview
```
Copy the IDs from the output into your `wrangler.jsonc` file.

#### Set Secrets
Configure your Slack tokens and Admin credentials:
```bash
# Slack Secrets
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SLACK_SIGNING_SECRET

# Admin UI Credentials
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
```

### 3. Deployment
```bash
# Install dependencies
npm install

# Deploy to Cloudflare
npx wrangler deploy
```

## Managing Triggers

### Using the Admin UI
Once deployed, navigate to `https://your-worker-url.workers.dev/admin`.
1. Log in with your `ADMIN_USERNAME` and `ADMIN_PASSWORD`.
2. Add, edit, or delete triggers directly in the browser.
3. Click **Save All Changes** to update the KV database instantly.

### Trigger Configuration
Each trigger supports the following properties:

| Property | Type | Description |
| :--- | :--- | :--- |
| `pattern` | `string` | The text or regex pattern to match. |
| `regex` | `boolean` | Treat `pattern` as a regular expression (case-insensitive). |
| `response` | `string` | The message text the bot will send. |
| `type` | `string` | `"permanent"` or `"temporary"`. |
| `delay` | `number` | Delay (ms) before deletion for `"temporary"` messages. |
| `triggerOnThreads` | `boolean` | If `false`, ignores replies in threads. |
| `channels` | `array` | Optional list of Listen Channel IDs. |
| `excludeUsers` | `array` | Optional list of User IDs to ignore. |
| `targetChannel` | `string` | Optional Channel ID for cross-channel alerts. |

### Placeholder Support
Use `{animal}` in your response string to insert a random animal emoji (e.g., 🦁, 🐙, 🦋) automatically. Requires `randomAnimalEmoji: true`.

## Maintenance
Triggers are prioritized as follows:
1. **Cloudflare KV**: If data exists in the `triggers` key, it is used.
2. **triggers.json**: Used only if the KV database is empty (initial setup).

To update the bot's code, run `npx wrangler deploy`. Your database triggers will remain intact.
