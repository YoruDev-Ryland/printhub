import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDatabase } from '../src/backup.js';

describe('backupDatabase', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('copies a database that is open and in WAL mode, including uncheckpointed writes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'printhub-backup-'));
    const live = new Database(join(dir, 'printhub.db'));
    live.pragma('journal_mode = WAL');
    live.exec('create table t (v text)');
    live.prepare('insert into t values (?)').run('kept');

    await backupDatabase(join(dir, 'printhub.db'), join(dir, 'copy.db'));
    live.prepare('insert into t values (?)').run('after');
    live.close();

    const copy = new Database(join(dir, 'copy.db'), { readonly: true });
    expect(copy.prepare('select v from t').all()).toEqual([{ v: 'kept' }]);
    copy.close();
  });

  it('fails when the source does not exist, and creates nothing', async () => {
    dir = mkdtempSync(join(tmpdir(), 'printhub-backup-'));
    await expect(backupDatabase(join(dir, 'missing.db'), join(dir, 'copy.db'))).rejects.toThrow();
    expect(existsSync(join(dir, 'missing.db'))).toBe(false);
    expect(existsSync(join(dir, 'copy.db'))).toBe(false);
  });
});
