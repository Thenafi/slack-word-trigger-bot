// Encode private text as UTF-8 hex so SQL metacharacters, newlines, and emoji
// survive both Wrangler and SQLite. Keep each statement under 100 KB.
export function importSql(text) {
  if (Buffer.byteLength(text) > 1000000) throw new Error('Rules exceed the 1 MB configuration limit.');
  const chunks = text.match(/.{1,10000}/gsu).map(part => "CAST(X'" + Buffer.from(part).toString('hex') + "' AS TEXT)");
  const update = value => 'UPDATE bot_config SET triggers=' + value +
    ', revision=revision+1 WHERE id=1 AND triggers IS NULL;';
  if (chunks.length === 1) return update(chunks[0]);

  // Stage only large exports. No partial set of rules is ever exposed to the
  // Worker. A distinct table prevents concurrent imports mixing their chunks.
  const table = 'import_' + crypto.randomUUID().replaceAll('-', '');
  return [
    'CREATE TABLE ' + table + ' (seq INTEGER PRIMARY KEY, part TEXT NOT NULL);',
    ...chunks.map((chunk, i) => 'INSERT INTO ' + table + ' VALUES (' + i + ',' + chunk + ');'),
    update("(SELECT group_concat(part, '') FROM (SELECT part FROM " + table + ' ORDER BY seq))'),
    'DROP TABLE ' + table + ';',
  ].join('\n');
}
