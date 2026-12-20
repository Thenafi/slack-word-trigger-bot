-- NULL means the original KV rules have never been imported. [] is an
-- intentional empty list and must never be overwritten by a subsequent import.
CREATE TABLE bot_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL DEFAULT 0,
    triggers TEXT CHECK (triggers IS NULL OR json_type(triggers) = 'array'),
    email TEXT CHECK (email IS NULL OR json_type(email) = 'object')
);
INSERT INTO bot_config(id) VALUES (1);

CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
    created_at INTEGER NOT NULL
);

-- A successful temporary post becomes a delete job, using only the timestamp
-- returned by Slack. Keep completed IDs briefly to suppress event retries.
CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('post','delete')),
    channel TEXT NOT NULL,
    payload TEXT,
    message_ts TEXT,
    due_at INTEGER NOT NULL,
    lease_until INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed')),
    CHECK (action != 'delete' OR message_ts IS NOT NULL)
);
CREATE INDEX jobs_ready ON jobs(status, due_at);
CREATE INDEX jobs_event ON jobs(event_id);

CREATE TABLE email_checks (
    event_id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    source_ts TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    verdict TEXT NOT NULL,
    hosts TEXT NOT NULL
);
CREATE INDEX checks_time ON email_checks(checked_at);
