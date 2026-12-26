import { sameSecret } from './auth.js';
import { check, InputError, isObject, PROVIDERS, readConfig, saveConfig } from './config.js';
import { readStatus, retryJob } from './jobs.js';

async function adminAuthorized(request, env) {
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD) return false;
  const auth = request.headers.get('Authorization')?.match(/^Basic\s+(\S+)$/i);
  if (!auth) return false;
  try {
    const bytes = Uint8Array.from(atob(auth[1]), char => char.charCodeAt(0));
    const provided = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return await sameSecret(provided, env.ADMIN_USERNAME + ':' + env.ADMIN_PASSWORD);
  } catch { return false; }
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

async function configRoute(request, db, path) {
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
    if (method === 'PUT' || Array.isArray(body)) {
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
  const write = request.method !== 'GET';
  try {
    if (!await adminAuthorized(request, env)) return new Response('Unauthorized', {
      status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Trigger admin", charset="UTF-8"', 'Cache-Control': 'no-store' },
    });
    if (!url.pathname.startsWith('/admin/api/')) return serveAdmin(request, env, url.pathname);
    if (write) {
      const origin = request.headers.get('Origin');
      check((!origin || origin === url.origin) && request.headers.get('Sec-Fetch-Site') !== 'cross-site',
        'Cross-origin changes are disabled.', 403);
    }
    const path = url.pathname.slice('/admin/api'.length);
    if (path === '/status' && !write) return json(await readStatus(env.DB));
    if (path === '/retry' && request.method === 'POST') return json(await retryJob(env.DB, (await readBody(request))?.id));
    return await configRoute(request, env.DB, path);
  } catch (err) {
    if (err instanceof InputError) return json({ error: err.message }, err.status);
    console.error('Configuration request failed', err.name);
    return json({ error: 'Could not access bot configuration.' }, 500);
  }
}
