export const AUTOMATIONS_CHANNEL = 'C04SDEC0UHZ';
export const ALIAS_PATTERN = '[a-zA-Z0-9]+@castlehost\\.com';

// Exact HTTPS hosts from the providers' help and account pages. Opt in per
// provider in the dashboard. See README for the sources and review date.
export const PROVIDERS = {
  Airbnb: ['www.airbnb.com', 'www.airbnb.es', 'www.airbnb.it', 'www.airbnb.at', 'www.airbnb.co.uk'],
  'Booking.com': ['www.booking.com', 'admin.booking.com', 'account.booking.com', 'partner.booking.com'],
  Vrbo: ['www.vrbo.com', 'host.vrbo.com', 'help.vrbo.com', 'accounts.expediagroup.com'],
};

// Footer links to a provider's own app and social pages. The path must match
// exactly, since anyone can post elsewhere on these sites. null allows any path
// on a host that only the provider controls.
export const OFFICIAL_PAGES = {
  'airbnb.sng.link': null,
  'www.instagram.com': ['/airbnb'],
  'www.tiktok.com': ['/@airbnb'],
  'www.youtube.com': ['/@airbnb'],
  'twitter.com': ['/airbnb'],
  'www.facebook.com': ['/airbnb'],
};

export function defaultEmail() {
  return { enabled: true, channels: [AUTOMATIONS_CHANNEL], mode: 'all', trustedHosts: [], deleteAfterMs: 0 };
}

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function check(condition, message, status) {
  if (!condition) throw new InputError(message, status);
}

export function isObject(obj) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj);
}

function checkList(values, field) {
  check(Array.isArray(values) && values.length <= 500 &&
    values.every(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(x)),
  field + ' must be an array of Slack IDs.');
}

function validateDelay(value) {
  check(Number.isSafeInteger(value) && value > 0 && value <= 365 * 86400000,
    'Deletion delay must be a positive number of milliseconds up to one year.');
}

export function normalizeRules(rules, { importing = false } = {}) {
  check(Array.isArray(rules) && rules.length <= 500, 'Expected an array of up to 500 triggers.');
  const ids = new Set();
  return rules.map((raw, i) => {
    const label = 'Rule ' + (i + 1) + ' – ';
    check(isObject(raw), label + 'expected a rule object.');
    const rule = { ...raw };
    rule.id ??= importing ? 'legacy-' + (i + 1) : crypto.randomUUID();
    check(typeof rule.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(rule.id) && !ids.has(rule.id),
      label + 'missing, duplicate or invalid ID.');
    ids.add(rule.id);
    check(typeof rule.pattern === 'string' && rule.pattern.trim() && rule.pattern.length <= 2000,
      label + 'enter a pattern.');
    check(typeof rule.response === 'string' && rule.response.trim() && rule.response.length <= 39000,
      label + 'enter a response of up to 39,000 characters.');
    if (rule.type === 'regular' || rule.type === undefined) rule.type = 'permanent';
    check(['permanent', 'temporary'].includes(rule.type), label + 'unknown response type.');
    for (const flag of ['enabled', 'regex', 'matchEmailRecipients', 'matchEmailContent', 'triggerOnThreads', 'randomAnimalEmoji', 'includeLink']) {
      if (rule[flag] !== undefined) check(typeof rule[flag] === 'boolean', label + flag + ' must be a boolean.');
    }
    if (rule.regex) {
      try { new RegExp(rule.pattern, 'i'); }
      catch { throw new InputError(label + 'invalid regular expression.'); }
    }
    for (const field of ['channels', 'excludeUsers']) {
      if (rule[field] !== undefined) checkList(rule[field], label + field);
    }
    if (rule.targetChannel !== undefined && rule.targetChannel !== '') checkList([rule.targetChannel], label + 'targetChannel');
    if (rule.type === 'temporary') {
      rule.delay ??= 5000;
      validateDelay(rule.delay);
    }
    if (rule.matchEmailRecipients === undefined && rule.pattern === ALIAS_PATTERN &&
        rule.channels?.includes(AUTOMATIONS_CHANNEL)) rule.matchEmailRecipients = true;
    return rule;
  });
}

export function normalizeEmail(input) {
  const defaults = defaultEmail();
  check(isObject(input) && Object.keys(input).every(k => Object.hasOwn(defaults, k)), 'Unknown email setting.');
  const email = { ...defaults, ...input };
  check(typeof email.enabled === 'boolean', 'enabled must be a boolean.');
  check(['all', 'warnings'].includes(email.mode), 'Use all or warnings for mode.');
  checkList(email.channels, 'channels');
  check(Array.isArray(email.trustedHosts) && email.trustedHosts.length <= 500, 'Enter up to 500 trusted hosts.');
  email.trustedHosts = [...new Set(email.trustedHosts.map(value => {
    check(typeof value === 'string', 'Enter hostnames only.');
    const host = value.trim().toLowerCase();
    check(host.length <= 253 && host.includes('.') && /^[a-z]{2,63}$/.test(host.split('.').at(-1)) &&
      host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)),
    'Enter exact hostnames such as www.airbnb.com without wildcards, paths or protocols.');
    return host;
  }))];
  if (email.deleteAfterMs !== 0) validateDelay(email.deleteAfterMs);
  return email;
}

export async function readConfig(db) {
  const row = await db.prepare('SELECT * FROM bot_config WHERE id = 1').first();
  if (!row) throw new Error('Missing D1 configuration');
  return {
    revision: row.revision,
    triggers: row.triggers === null ? [] : JSON.parse(row.triggers),
    email: row.email === null ? defaultEmail() : JSON.parse(row.email),
  };
}

export async function saveConfig(db, revision, changes) {
  const rules = changes.triggers === undefined ? null : JSON.stringify(normalizeRules(changes.triggers));
  const email = changes.email === undefined ? null : JSON.stringify(normalizeEmail(changes.email));
  check(rules !== null || email !== null, 'Supply triggers or email settings.');
  check(new TextEncoder().encode(rules ?? '').length <= 1000000, 'Rules exceed the 1 MB limit.');
  const saved = await db.prepare(`
    UPDATE bot_config SET triggers = COALESCE(?,triggers), email = COALESCE(?,email), revision = revision + 1
    WHERE id = 1 AND revision = ? RETURNING revision
  `).bind(rules, email, revision).first();
  check(saved, 'Another editor changed settings. Reload and try again.', 409);
  return {
    revision: saved.revision,
    ...(rules !== null && { triggers: JSON.parse(rules) }),
    ...(email !== null && { email: JSON.parse(email) }),
  };
}
