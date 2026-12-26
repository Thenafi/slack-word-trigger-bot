import { api } from './api.js';
import { mcp } from './mcp.js';
import { processMessage } from './messages.js';
import { scheduled } from './jobs.js';

export async function verifySignature(timestamp, body, signature, secret) {
  if (!secret || !/^\d+$/.test(timestamp) || !/^v0=[a-f0-9]{64}$/i.test(signature) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(signature.slice(3).match(/../g), pair => parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode('v0:' + timestamp + ':' + body));
}

export default {
  scheduled,
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
    if (pathname.startsWith('/admin')) return api(request, env);
    if (pathname === '/mcp') return mcp(request, env);
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const body = await request.text();
    if (!await verifySignature(request.headers.get('X-Slack-Request-Timestamp'), body,
      request.headers.get('X-Slack-Signature'), env.SLACK_SIGNING_SECRET)) {
      return new Response('Invalid signature', { status: 403 });
    }
    let payload;
    try { payload = JSON.parse(body); }
    catch { return new Response('Invalid JSON', { status: 400 }); }
    if (payload?.type === 'url_verification') return Response.json({ challenge: payload.challenge });
    if (payload?.type === 'event_callback' && payload.event?.type === 'message') {
      // Acknowledge before database/file I/O. Scheduled deletions never wait here.
      ctx.waitUntil(processMessage(payload.event, env, payload.event_id).catch(error => {
        console.error('Message processing failed', payload.event_id, error.name);
      }));
    }
    return new Response('OK');
  },
};
