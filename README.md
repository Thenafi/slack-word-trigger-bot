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
Edit `triggers.json` to define your rules:
```json
{
  "pattern": "word",
  "regex": false,
  "response": "Reply text",
  "type": "regular",
  "channels": ["C12345"] // Optional
}
```
Set `type` to `"temporary"` and add `"delay": 5000` (ms) for self-deleting messages.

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
