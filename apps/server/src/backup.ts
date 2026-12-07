import Database from 'better-sqlite3';
import { pathToFileURL } from 'node:url';

/** Copies the database at `source` to `target` with SQLite's online backup, so Printhub can keep running. */
export async function backupDatabase(source: string, target: string): Promise<void> {
  const db = new Database(source, { fileMustExist: true });
  try {
    await db.backup(target);
  } finally {
    db.close();
  }
}

// `node backup.js <database> <target>`, used by the printhub-backup command in the container.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) {
    console.error('usage: node backup.js <database> <target>');
    process.exit(64);
  }
  backupDatabase(source, target).catch((err: unknown) => {
    console.error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
