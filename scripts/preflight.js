import { requireRemoteId, query, wrangler } from './wrangler.js';

try {
  requireRemoteId();
  const row = query('--remote', 'SELECT triggers IS NOT NULL AS ready FROM bot_config WHERE id=1');
  if (!Number(row?.ready)) throw new Error('Import and verify the current KV rules before deployment.');
  const secrets = JSON.parse(wrangler('secret', 'list'));
  for (const name of ['ADMIN_USERNAME', 'ADMIN_PASSWORD', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'MCP_API_KEY']) {
    if (!secrets.some(s => s.name === name)) throw new Error('Missing Worker secret ' + name);
  }
  console.log('D1 and Worker secrets are present.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
