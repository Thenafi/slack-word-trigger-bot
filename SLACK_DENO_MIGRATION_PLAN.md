# Slack Deno Migration Plan

## Goal

Migrate the current Cloudflare Worker-based Slack trigger bot to a Slack-hosted Deno workflow app.

The migrated app should:

- Listen for Slack messages.
- Match configured keyword/regex triggers.
- Post configured bot responses.
- Support temporary bot messages that last days or weeks.
- Delete temporary bot messages later using a reliable scheduled cleanup system.
- Store trigger configuration in Slack Datastore.
- Provide a Slack-native admin/config interface.
- Restrict configuration changes to the approved admin user.
- Keep an audit trail of config changes.

## Confirmed Admin Decision

Admin interface location:

- **Option A: DM with the admin user**

Authorized admin user:

```text
U03S5GQ2CDP
```

Only this Slack user ID should be allowed to open the admin panel or make configuration changes.

Authorization checks must be enforced in every admin action, including:

- Opening the admin workflow
- Viewing configs
- Adding triggers
- Editing triggers
- Enabling/disabling triggers
- Deleting triggers
- Importing JSON
- Exporting JSON
- Refreshing the admin panel

## Viability Summary

The migration is viable with the revised Deno plan.

Slack-hosted Deno supports the required building blocks:

- `MessagePosted` event triggers for listening to Slack messages.
- Scheduled triggers for recurring cleanup jobs.
- Slack Datastore for trigger configs, pending deletion jobs, audit logs, and settings.
- Slack Web API calls from custom functions.
- Interactive messages, forms, and modals.
- `chat.postMessage` for posting bot responses.
- `chat.delete` for deleting bot-authored messages.

Important correction from the original idea:

- Slack App Home is **not available** to apps created with the Deno Slack SDK.
- The admin UI should use a Deno workflow/link trigger, DM messages, interactive buttons, and modals instead of App Home.

## Current App Summary

The current project is a Cloudflare Worker Slack bot.

Relevant existing files:

- `src/index.js`
- `wrangler.jsonc`
- `README.md`
- `triggers.example.json`

Current temporary-message behavior:

1. Bot posts a message using `chat.postMessage`.
2. Worker waits with `setTimeout`.
3. Worker deletes the message using `chat.delete`.

This is acceptable for short delays, but not for long delays like days or weeks.

Known current config/storage behavior:

- Trigger configs are stored in Cloudflare KV.
- The admin UI uses Basic Auth.
- Slack request signing is verified manually in the Worker.

Known trigger features to preserve:

- Keyword matching
- Regex matching
- Channel scoping
- Excluded users
- Thread behavior controls
- Target channel responses
- Random emoji placeholder replacement

Known cleanup item:

- `src/index.js` imports `../triggers.json`, but the repository currently contains `triggers.example.json`, not an actual `triggers.json`.
- The migration should normalize the trigger schema and remove this mismatch.

## Target Architecture

```mermaid
flowchart TD
    A[User posts message in Slack] --> B[MessagePosted event trigger]
    B --> C[Trigger matching function]
    C --> D{Matched enabled config?}
    D -- No --> E[Do nothing]
    D -- Yes --> F[Post bot response with chat.postMessage]
    F --> G{Temporary response?}
    G -- No --> H[Done]
    G -- Yes --> I[Store pending deletion in Slack Datastore]
    I --> J[Recurring scheduled cleanup workflow]
    J --> K[Query due pending deletions]
    K --> L[Delete bot message with chat.delete]
    L --> M[Update deletion status]
```

## Slack Deno Components

### 1. Message Event Workflow

Use a `MessagePosted` event trigger.

Responsibilities:

- Receive Slack message events.
- Ignore bot/app messages to avoid loops.
- Ignore messages from excluded users.
- Load active trigger configs from Slack Datastore.
- Match keyword/regex triggers.
- Post configured response.
- Store pending deletion record if the response is temporary.

Required considerations:

- `MessagePosted` requires filters.
- The app must be a member of channels it monitors.
- The app can be scoped to specific channels or all channels where it is a member.
- `all_resources: true` can create high workflow volume and should be used carefully.

Likely required scopes:

- `channels:history`
- `groups:history`
- `im:read`
- `mpim:read`
- `chat:write`
- `datastore:read`
- `datastore:write`

### 2. Trigger Config Datastore

Datastore name:

```text
trigger_configs
```

Suggested fields:

```text
id
name
enabled
type
pattern
case_sensitive
channels
excluded_users
response_text
response_blocks
target_channel
reply_in_thread
temporary
delete_after_seconds
created_by
created_at
updated_by
updated_at
```

Notes:

- `type` should be normalized, likely to `keyword` and `regex`.
- Regex configs should be validated before saving.
- Invalid configs should be rejected in the admin modal.
- Config query logic must handle pagination.

### 3. Pending Deletions Datastore

Datastore name:

```text
pending_deletions
```

Suggested fields:

```text
id
trigger_config_id
channel
message_ts
delete_at
status
attempts
last_error
created_at
updated_at
deleted_at
```

Suggested statuses:

```text
pending
deleting
deleted
not_found
failed
skipped
```

Important deletion rule:

- Slack `chat.delete` can delete bot-authored messages posted by this bot.
- Do not post temporary messages using impersonation/customized identity if they need to be deleted later.

### 4. Scheduled Cleanup Workflow

Use one recurring scheduled workflow, likely hourly by default.

Responsibilities:

1. Query `pending_deletions` where:

```text
status = pending
AND delete_at <= now
```

2. Paginate through all datastore results.
3. Call `chat.delete` for each due message.
4. Update the deletion record status.
5. Retry transient failures when appropriate.
6. Respect Slack rate limits and `Retry-After` responses.

Why this is preferred:

- Simpler than creating one scheduled trigger per temporary message.
- Better for days/weeks-long temporary messages.
- Avoids long-running timers.
- Avoids trigger-management overhead.

Expected behavior:

- Deletion is approximate to the cleanup schedule.
- If the cleanup runs hourly, messages may be deleted up to about one hour late.
- For days/weeks-long temporary messages, this is acceptable.

Datastore TTL usage:

- TTL may be used to expire old records after retention.
- TTL should **not** be used as the actual deletion scheduler because expiration can lag.

### 5. Audit Log Datastore

Datastore name:

```text
audit_logs
```

Suggested fields:

```text
id
actor_user_id
action
entity_type
entity_id
before
after
created_at
```

Audit events should be written for:

- Trigger created
- Trigger edited
- Trigger enabled
- Trigger disabled
- Trigger deleted
- Config imported
- Config exported
- Admin panel opened
- Unauthorized access attempt

## Admin UI Plan

The admin UI will be Slack-native but not App Home.

It will use:

- A Deno link trigger/workflow shortcut.
- A DM with the authorized admin user.
- Interactive Slack messages with buttons.
- Modals/forms for add/edit actions.

### Admin Flow

```mermaid
flowchart TD
    A[Admin clicks Manage Trigger Bot workflow] --> B{User ID is U03S5GQ2CDP?}
    B -- No --> C[Deny access and log attempt]
    B -- Yes --> D[Open or create DM with admin]
    D --> E[Post config panel parent message]
    E --> F[Post trigger configs in thread]
    F --> G[Admin clicks button]
    G --> H{Authorized user?}
    H -- No --> I[Deny action and log attempt]
    H -- Yes --> J[Open modal or perform action]
    J --> K[Update Slack Datastore]
    K --> L[Write audit log]
    L --> M[Refresh config panel/thread]
```

### Config Panel Parent Message

Example parent message:

```text
Trigger Bot Config Panel
Admin: <@U03S5GQ2CDP>
Generated: 2026-06-24 10:30

Use the buttons below to manage trigger configs.
```

Suggested parent buttons:

```text
[Add New Trigger] [Import JSON] [Export JSON] [Refresh Config List] [Close Panel]
```

### Per-Config Thread Message

Example config reply:

```text
Trigger: birthday-reply
Status: enabled
Type: keyword
Pattern: birthday
Channels: #general, #random
Excluded users: none
Response: Happy birthday! :party:
Temporary: yes, delete after 7 days
Thread behavior: reply in thread
Target channel: same channel

[Edit] [Disable] [Delete]
```

### Add Trigger Flow

1. Admin clicks `Add New Trigger`.
2. App opens a modal.
3. Admin enters:
   - Name
   - Type: keyword or regex
   - Pattern
   - Channels
   - Excluded users
   - Response text
   - Thread behavior
   - Temporary yes/no
   - Delete-after duration if temporary
4. App validates input.
5. App writes config to `trigger_configs`.
6. App writes audit log.
7. App refreshes the config panel.

### Edit Trigger Flow

1. Admin clicks `Edit` on a trigger config.
2. App verifies the clicking user is `U03S5GQ2CDP`.
3. App loads the selected config from datastore.
4. App opens a modal prefilled with current values.
5. Admin submits changes.
6. App validates input.
7. App updates `trigger_configs`.
8. App writes audit log with before/after values.
9. App refreshes the config panel.

### Enable/Disable Trigger Flow

1. Admin clicks `Enable` or `Disable`.
2. App verifies authorization.
3. App updates the config status.
4. App writes audit log.
5. App updates or refreshes the config panel.

### Delete Trigger Flow

1. Admin clicks `Delete`.
2. App verifies authorization.
3. App opens a confirmation modal.
4. If confirmed, app deletes or soft-deletes the config.
5. App writes audit log.
6. App refreshes the config panel.

Recommended behavior:

- Prefer soft delete first, using a status like `deleted`, so config history is recoverable.

### Import/Export JSON

Export:

- Admin clicks `Export JSON`.
- App reads all trigger configs.
- App posts a JSON export in the admin DM or uploads a file if supported/appropriate.

Import:

- Admin clicks `Import JSON`.
- App opens a modal or workflow input for JSON.
- App validates all configs before saving.
- App writes imported configs to datastore.
- App writes audit log.
- App refreshes the config panel.

## Temporary Message Strategy

Use normal Slack messages for temporary responses:

```text
chat.postMessage -> store pending deletion -> scheduled cleanup -> chat.delete
```

Do not use:

- `setTimeout` for long delays.
- `chat.postEphemeral` for temporary messages lasting days/weeks.
- `chat.scheduleMessage` for deleting already-posted messages.

Reasoning:

- Deno custom functions have short execution timeouts.
- Ephemeral messages do not persist reliably across sessions/reloads.
- Scheduled Slack messages schedule future posts, not deletion of already-posted messages.
- `chat.deleteScheduledMessage` only deletes pending scheduled messages, not messages already posted.

## Rate Limits and Reliability

Implementation should account for:

- Slack Web API rate limits.
- `chat.postMessage` limits, especially around one message per second per channel.
- `chat.delete` rate limits.
- `Retry-After` responses on HTTP 429.
- Event trigger volume limits.
- Datastore query pagination.
- Partial failures in datastore bulk operations.

Cleanup workflow should avoid deleting too aggressively in a single run if there are many due records.

## Required Slack Plan / Platform Constraints

Important constraints:

- Slack-hosted Deno workflow apps require a paid Slack plan, unless using a Slack Developer Program sandbox.
- Deno Slack SDK workflow apps are not eligible for Slack Marketplace.
- App Home is not available for Deno Slack SDK apps.
- Interactivity pointers are short-lived, so admin modals should be opened from direct user interactions like button clicks or workflow/link trigger clicks.
- The app must be invited to channels where it should listen.

## Implementation Steps

### Phase 1: Project Setup

- Scaffold Slack-hosted Deno app structure.
- Define manifest scopes.
- Define datastores.
- Add environment/config for authorized admin user `U03S5GQ2CDP`.
- Add basic shared utility modules.

### Phase 2: Config Schema Migration

- Normalize trigger config schema.
- Map existing `triggers.example.json` format to the new datastore schema.
- Preserve current behavior where possible.
- Validate keyword and regex configs.

### Phase 3: Message Matching

- Port matching logic from the Cloudflare Worker.
- Add event trigger for `MessagePosted`.
- Filter bot/app messages.
- Support channel scoping and excluded users.
- Post responses using `chat.postMessage`.

### Phase 4: Temporary Message Deletion

- Store pending deletion records after temporary responses.
- Add recurring scheduled cleanup workflow.
- Implement due deletion query with pagination.
- Delete messages using `chat.delete`.
- Update deletion statuses.
- Add retry/error handling.

### Phase 5: Admin DM Interface

- Create `Manage Trigger Bot` workflow/link trigger.
- Verify admin user ID.
- Open or use DM with admin.
- Post config panel parent message.
- Post configs as thread replies.
- Add buttons for add/edit/enable/disable/delete/import/export/refresh.
- Add modals for create/edit/delete confirmation/import.
- Write audit logs for every admin action.

### Phase 6: Validation

- Test on a Slack Developer Program sandbox or paid Slack workspace.
- Verify message matching.
- Verify temporary message cleanup.
- Verify admin-only authorization.
- Verify unauthorized clicks are denied.
- Verify audit logs.
- Verify datastore pagination.
- Verify Slack rate-limit handling.

## Open Decisions

These can be finalized during implementation:

1. Cleanup schedule frequency:
   - Recommended default: hourly.
2. Whether delete means hard delete or soft delete for trigger configs:
   - Recommended default: soft delete.
3. Whether admin user ID is hardcoded in the manifest/env or stored in datastore:
   - Recommended default: app config/env for first version.
4. Whether message listener should monitor:
   - specific configured channels, or
   - all channels where the app is a member.
5. JSON import/export format:
   - exact legacy compatibility vs cleaned new schema.

## Recommended Defaults

Use these unless changed later:

- Admin panel location: DM with `<@U03S5GQ2CDP>`.
- Admin permission: only `U03S5GQ2CDP`.
- Temporary message cleanup: hourly scheduled workflow.
- Trigger deletion: soft delete.
- Config source of truth: Slack Datastore.
- Admin UI: link trigger + DM thread + buttons + modals.
- App Home: not used.
- Temporary responses: normal bot-authored `chat.postMessage` messages.
- Deletion: `chat.delete` from scheduled cleanup workflow.
