# Slack Word Trigger Bot

A lightweight Slack bot hosted on **Cloudflare Workers** that monitors messages and responds based on keywords or regex patterns defined in a JSON file.

## Features

-   **Keyword & Regex Triggers**: Match messages using simple strings or complex regular expressions.
-   **Temporary Messages**: Automatically delete bot responses after a configurable delay.
-   **Channel Scoping**: Limit triggers to specific channels or groups.
-   **Secure**: Implements Slack request signature verification.
-   **Serverless**: Runs on Cloudflare Workers for high performance and low cost.

## Project Structure

-   `src/index.js`: Main worker logic.
-   `triggers.json`: Active trigger definitions.
-   `triggers.example.json`: Reference examples for trigger configurations.
-   `wrangler.jsonc`: Cloudflare Worker configuration.

## Setup Instructions

### 1. Create a Slack App
1.  Go to [api.slack.com/apps](https://api.slack.com/apps) and create a new app.
2.  **OAuth & Permissions**: Add `chat:write`, `channels:history`, `groups:history`, `im:history`, and `mpim:history` scopes.
3.  **Event Subscriptions**: Enable events and subscribe to `message.channels`, `message.groups`, `message.im`, and `message.mpim`.
4.  **Install App**: Install to your workspace and copy the **Bot User OAuth Token**.
5.  **Signing Secret**: Copy the **Signing Secret** from the Basic Information page.

### 2. Local Configuration
Create a `.dev.vars` file in the root directory:
```env
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_SIGNING_SECRET=your-signing-secret
```

### 3. Configure Triggers
Edit `triggers.json` to define your rules. You can use any of the following properties for each trigger object:

| Property | Type | Description |
| :--- | :--- | :--- |
| `pattern` | `string` | The text or regex pattern to match. |
| `regex` | `boolean` | Set to `true` to treat `pattern` as a regular expression (case-insensitive). |
| `response` | `string` | The message text the bot will send. |
| `type` | `string` | `"regular"` for normal responses or `"temporary"` for self-deleting messages. |
| `delay` | `number` | **(In milliseconds)** Delay before deleting if `type` is `"temporary"`. Defaults to `5000` (5s). |
| `triggerOnThreads` | `boolean` | If `false`, the bot ignores messages that are already replies in a thread. |
| `channels` | `array` | Optional list of Channel IDs (e.g., `["C012345"]`) where the trigger works. |
| `excludeUsers` | `array` | Optional list of User IDs to ignore (e.g., `["U012345"]`). |
| `targetChannel` | `string` | Optional Channel ID to send the response to (cross-channel alerting). |
| `includeLink` | `boolean` | If `true` (and `targetChannel` is set), appends a link to the original message. |
| `randomAnimalEmoji` | `boolean` | If `true`, replaces `{animal}` placeholders in `response` with a random animal emoji each time. |

### Example Triggers
```json
{
  "pattern": "urgent",
  "regex": false,
  "response": "🚨 This message was flagged as urgent!",
  "type": "temporary",
  "delay": 30000,
  "channels": ["C12345"],
  "triggerOnThreads": false
}
```

```json
{
  "pattern": ":warning:ALERT",
  "regex": false,
  "response": "{animal}{animal}{animal} Action items alert! Please read before taking action.",
  "type": "permanent",
  "channels": ["C12345"],
  "targetChannel": "C67890",
  "includeLink": true,
  "randomAnimalEmoji": true
}
```
> Use `{animal}` placeholders in `response` — each one is replaced with a different random animal emoji (e.g. 🦊🐙🦕) to grab attention.

### 4. Deployment
```bash
# Install dependencies
npm install

# Run locally
npx wrangler dev

# Deploy to Cloudflare
npx wrangler deploy

# Set production secrets
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SLACK_SIGNING_SECRET
```

## Maintenance
To update triggers, simply edit `triggers.json` and run `npx wrangler deploy`.
