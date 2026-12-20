import { check, InputError, isObject, PROVIDERS, readConfig, saveConfig } from './config.js';

const encoder = new TextEncoder();
const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const digest = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));

async function adminAuthorized(request, env) {
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD) return false;
  const auth = request.headers.get('Authorization')?.match(/^Basic\s+(\S+)$/i);
  if (!auth) return false;
  try {
    const bytes = Uint8Array.from(atob(auth[1]), char => char.charCodeAt(0));
    const provided = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const expected = env.ADMIN_USERNAME + ':' + env.ADMIN_PASSWORD;
    const a = await digest(provided);
    const b = await digest(expected);
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
    return difference === 0;
  } catch { return false; }
}

async function authorizeKey(request, db) {
  const token = request.headers.get('Authorization')?.match(/^Bearer (swb_[0-9a-f]{64})$/i)?.[1];
  if (!token) return null;
  const key = await db.prepare('SELECT scope FROM api_keys WHERE digest=?').bind(hex(await digest(token))).first();
  return key?.scope;
}

function json(value, status = 200, revision) {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (revision !== undefined) headers.ETag = '"' + revision + '"';
  return Response.json(value, { status, headers });
}

async function readBody(request) {
  check(request.headers.get('Content-Type')?.split(';')[0].trim() === 'application/json', 'Use application/json.', 415);
  check(Number(request.headers.get('Content-Length')) <= 1200000, 'Request too large.', 413);
  try {
    const text = await request.text();
    check(text.length <= 1200000, 'Request too large.', 413);
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError('Invalid JSON.');
  }
}

async function keyRoute(request, db, path) {
  if (path === '/keys' && request.method === 'GET') {
    const rows = await db.prepare('SELECT id,name,scope,created_at FROM api_keys ORDER BY created_at DESC').all();
    return json(rows.results);
  }
  if (path === '/keys' && request.method === 'POST') {
    const body = await readBody(request);
    check(isObject(body) && typeof body.name === 'string' && body.name.trim() && body.name.length <= 80,
      'Enter a key name of up to 80 characters.');
    const scope = body.scope ?? 'read';
    check(['read', 'write'].includes(scope), 'Choose read or write.');
    const token = 'swb_' + hex(crypto.getRandomValues(new Uint8Array(32)));
    const key = { id: crypto.randomUUID(), name: body.name.trim(), scope, created_at: Date.now() };
    await db.prepare('INSERT INTO api_keys (id,name,scope,created_at,digest) VALUES (?,?,?,?,?)')
      .bind(key.id, key.name, key.scope, key.created_at, hex(await digest(token))).run();
    return json({ ...key, token }, 201);
  }
  if (/^\/keys\/[0-9a-f-]+$/.test(path) && request.method === 'DELETE') {
    const deleted = await db.prepare('DELETE FROM api_keys WHERE id=? RETURNING id').bind(path.slice(6)).first();
    check(deleted, 'Key not found.', 404);
    return json({ revoked: true });
  }
  return json({ error: 'Unknown key operation.' }, 405);
}

async function status(db) {
  const [counts, failed, recent] = await db.batch([
    db.prepare("SELECT action,status,COUNT(*) AS count,MIN(due_at) AS next FROM jobs WHERE status!='done' GROUP BY action,status"),
    db.prepare("SELECT id,channel,action,attempts,error FROM jobs WHERE status='failed' ORDER BY due_at DESC LIMIT 20"),
    db.prepare('SELECT channel,source_ts,checked_at,verdict,hosts FROM email_checks ORDER BY checked_at DESC LIMIT 20'),
  ]);
  return json({ jobs: counts.results, failed: failed.results,
    checks: recent.results.map(row => ({ ...row, hosts: JSON.parse(row.hosts) })) });
}

async function configRoute(request, db, path, admin) {
  const method = request.method;
  const config = await readConfig(db);
  const { triggers, email, revision } = config;
  const match = path.match(/^\/triggers\/([a-zA-Z0-9_-]+)$/);
  const index = match ? triggers.findIndex(rule => rule.id === match[1]) : -1;
  if (match) check(index >= 0, 'Rule not found.', 404);
  if (method === 'GET') {
    if (path === '/config') return json(config, 200, revision);
    if (path === '/triggers') return json(triggers, 200, revision);
    if (match) return json(triggers[index], 200, revision);
    if (path === '/email-settings') return json(email, 200, revision);
    if (path === '/providers') return json(PROVIDERS);
    return json({ error: 'Not found.' }, 404);
  }
  const expected = request.headers.get('If-Match');
  if (expected !== null) check(expected === '"' + revision + '"', 'Configuration changed. Reload before saving.', 412);
  const save = changes => saveConfig(db, revision, changes);
  if (path === '/config' && method === 'PUT') {
    const body = await readBody(request);
    check(isObject(body) && Array.isArray(body.triggers) && isObject(body.email), 'Supply triggers and email.');
    const result = await save({ triggers: body.triggers, email: body.email });
    return json(result, 200, result.revision);
  }
  if (path === '/email-settings' && (method === 'PUT' || method === 'PATCH')) {
    const body = await readBody(request);
    check(isObject(body), 'Supply email settings.');
    const result = await save({ email: method === 'PATCH' ? { ...email, ...body } : body });
    return json(result.email, 200, result.revision);
  }
  if (path === '/triggers' && (method === 'PUT' || method === 'POST')) {
    const body = await readBody(request);
    // Preserve the original admin endpoint's POST of the complete rule array.
    if (method === 'PUT' || (admin && Array.isArray(body))) {
      const result = await save({ triggers: body });
      return json(method === 'POST' ? { success: true } : result.triggers, 200, result.revision);
    }
    check(isObject(body), 'Supply one rule.');
    const result = await save({ triggers: [...triggers, body] });
    return json(result.triggers.at(-1), 201, result.revision);
  }
  if (match && ['DELETE', 'PATCH', 'PUT'].includes(method)) {
    if (method === 'DELETE') triggers.splice(index, 1);
    else {
      const body = await readBody(request);
      check(isObject(body) && (!Object.hasOwn(body, 'id') || body.id === match[1]), 'Rule ID cannot be changed.');
      triggers[index] = { ...(method === 'PATCH' && triggers[index]), ...body, id: match[1] };
    }
    const result = await save({ triggers });
    return json(method === 'DELETE' ? { deleted: true } : result.triggers[index], 200, result.revision);
  }
  return json({ error: 'Unknown operation.' }, 405);
}

async function serveAdmin(request, env, path) {
  const assets = { '/admin': 'admin.html', '/admin/': 'admin.html', '/admin/app.js': 'app.js', '/admin/styles.css': 'styles.css' };
  if (request.method !== 'GET' || !Object.hasOwn(assets, path)) return new Response('Not found', { status: 404 });
  const asset = await env.ASSETS.fetch(new URL('/' + assets[path], request.url));
  const headers = new Headers(asset.headers);
  headers.set('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'");
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(asset.body, { status: asset.status, headers });
}

export async function api(request, env) {
  const url = new URL(request.url);
  const admin = url.pathname.startsWith('/admin');
  const write = request.method !== 'GET';
  try {
    if (admin) {
      if (!await adminAuthorized(request, env)) return new Response('Unauthorized', {
        status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Trigger admin", charset="UTF-8"', 'Cache-Control': 'no-store' },
      });
      if (!url.pathname.startsWith('/admin/api/')) return serveAdmin(request, env, url.pathname);
      if (write) {
        const origin = request.headers.get('Origin');
        check((!origin || origin === url.origin) && request.headers.get('Sec-Fetch-Site') !== 'cross-site',
          'Cross-origin changes are disabled.', 403);
      }
    } else {
      const scope = await authorizeKey(request, env.DB);
      check(scope, 'Missing or invalid API key.', 401);
      check(!write || scope === 'write', 'Read-only API key.', 403);
    }
    const path = url.pathname.slice((admin ? '/admin/api' : '/api/v1').length);
    if (admin && (path === '/keys' || path.startsWith('/keys/'))) return await keyRoute(request, env.DB, path);
    if (path === '/status' && !write) return await status(env.DB);
    if (path === '/retry' && request.method === 'POST') {
      const body = await readBody(request);
      check(typeof body?.id === 'string', 'Supply a failed job ID.');
      const row = await env.DB.prepare(
        "UPDATE jobs SET attempts=0, status='pending', due_at=?, error=NULL WHERE id=? AND status='failed' RETURNING id"
      ).bind(Date.now(), body.id).first();
      check(row, 'Failed job not found.', 404);
      return json({ queued: true });
    }
    return await configRoute(request, env.DB, path, admin);
  } catch (err) {
    if (err instanceof InputError) return json({ error: err.message }, err.status);
    console.error('Configuration request failed', err.name);
    return json({ error: 'Could not access bot configuration.' }, 500);
  }
}
