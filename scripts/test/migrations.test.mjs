/**
 * A deployment runs the migrations first, while the version before is still serving, and going back
 * after a failure leaves them in place. So a migration must work with the version before it: add
 * first, remove in a later release. A statement that takes something away needs a written reason.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const dir = new URL('../../packages/db/prisma/migrations/', import.meta.url);
/** Written before anything was deployed, so there was no version before them to break. */
const FIRST_DEPLOYABLE = '20261227';
const TAKES_AWAY = /\b(?:DROP\s+(?:TABLE|COLUMN|TYPE|VIEW)|RENAME\s+(?:TO|COLUMN)|ALTER\s+COLUMN\s+\S+\s+(?:SET\s+NOT\s+NULL|(?:SET\s+DATA\s+)?TYPE)|TRUNCATE)\b/i;

export function problems(sql) {
  return sql
    .split(';')
    .filter((s) => TAKES_AWAY.test(s.replace(/--.*$/gm, '')) && !/--\s*works with the version before:\s*\S.{9,}/i.test(s))
    .map((s) => s.trim().split('\n').at(-1).slice(0, 120));
}

test('new migrations work with the version before them', () => {
  for (const name of readdirSync(dir).filter((n) => /^\d{14}_/.test(n) && n >= FIRST_DEPLOYABLE)) {
    assert.deepEqual(problems(readFileSync(new URL(`${name}/migration.sql`, dir), 'utf8')), [], `${name} takes something away`);
  }
});

test('the check sees what it should', () => {
  assert.equal(problems('ALTER TABLE a ADD COLUMN b int; CREATE INDEX i ON a(b);').length, 0);
  for (const sql of ['ALTER TABLE a DROP COLUMN b;', 'DROP TABLE a;', 'ALTER TABLE a RENAME COLUMN b TO c;', 'ALTER TABLE a ALTER COLUMN b SET NOT NULL;', 'alter table a alter column b type text;']) assert.equal(problems(sql).length, 1, sql);
  assert.equal(problems('-- works with the version before: 1.4 stopped reading it\nALTER TABLE a DROP COLUMN b;').length, 0);
  assert.equal(problems('-- works with the version before: yes\nALTER TABLE a DROP COLUMN b;').length, 1);
  assert.equal(problems('-- we could DROP TABLE a later\nSELECT 1;').length, 0);
});
