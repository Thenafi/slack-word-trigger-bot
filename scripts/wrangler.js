import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(readFileSync(root + 'wrangler.jsonc', 'utf8'));

export function requireRemoteId() {
  const id = config.d1_databases.find(x => x.binding === 'DB')?.database_id;
  if (!id || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(id)) {
    throw new Error('Set DB.database_id in wrangler.jsonc to the ID from wrangler d1 create before using production.');
  }
}

export function wrangler(...args) {
  const output = spawnSync(process.execPath, [root + 'node_modules/wrangler/bin/wrangler.js', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Do not log KV exports, SQL with private data or raw command output.
  if (output.status !== 0) throw new Error('Wrangler ' + args.slice(0, 2).join(' ') +
    ' failed. Verify login, selected account, DB migration and namespace.');
  return output.stdout;
}

export function query(mode, sql) {
  const data = JSON.parse(wrangler('d1', 'execute', 'DB', mode, '--json', '--command', sql));
  if (!data[0]?.success) throw new Error('D1 query failed.');
  return data[0].results[0];
}
