import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeRules } from '../src/config.js';
import { importSql } from './import-sql.js';
import { query, requireRemoteId, wrangler } from './wrangler.js';

const legacyNamespace = 'c44ef9353f7d4536b75315eecd4fbf36';

function main() {
  const [mode, file, ...extra] = process.argv.slice(2);
  if (!['--local', '--remote'].includes(mode) || extra.length || (mode === '--remote' && file)) {
    throw new Error('Use npm run import:local -- path/to/rules.json or npm run import:kv.');
  }
  if (mode === '--remote') requireRemoteId();
  const fromSource = () => {
    const raw = mode === '--remote'
      ? wrangler('kv', 'key', 'get', 'triggers', '--namespace-id', legacyNamespace, '--remote')
      : readFileSync(file || 'triggers.json', 'utf8');
    let data;
    try { data = JSON.parse(raw); }
    catch { throw new Error('Missing or invalid trigger JSON. No fallback will be written.'); }
    return normalizeRules(data, { importing: true });
  };
  const rules = fromSource();
  const text = JSON.stringify(rules);
  const sql = importSql(text);
  const read = () => query(mode, 'SELECT triggers IS NULL AS empty, triggers FROM bot_config WHERE id=1');
  const before = read();
  if (!before) throw new Error('Run D1 migrations first.');
  if (Number(before.empty)) {
    const dir = mkdtempSync(join(tmpdir(), 'slack-trigger-import-'));
    try {
      const path = join(dir, 'import.sql');
      writeFileSync(path, sql, { mode: 0o600 });
      wrangler('d1', 'execute', 'DB', mode, '--file', path, '--yes', '--json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (read()?.triggers !== text) throw new Error('D1 differs from the source. Existing D1 rules were protected. Review before deploying.');
  if (mode === '--remote' && JSON.stringify(fromSource()) !== text) throw new Error('KV changed during import. Reconcile before deploying.');
  console.log('Verified ' + rules.length + ' ordered rules, including ' +
    rules.filter(r => r.matchEmailRecipients).length + ' with recipient matching. Source unchanged.');
}

try { main(); }
catch (error) { console.error(error instanceof SyntaxError ? 'Unexpected Wrangler response.' : error.message); process.exitCode = 1; }
