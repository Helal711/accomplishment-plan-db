/**
 * Thin SQLite driver abstraction compatible with:
 * 1. `better-sqlite3` (primary maintained Electron-compatible native SQLite driver for Windows Desktop)
 * 2. Node 22+ built-in `node:sqlite` (`DatabaseSync`) as an automatic fallback for Node test/CI runs
 *    when native `better-sqlite3` bindings are not compiled for the host platform.
 *
 * All queries strictly use parameterized prepared statements to prevent SQL injection.
 */

export interface SqliteStatement {
  run: (...params: unknown[]) => { changes?: number | bigint; lastInsertRowid?: number | bigint };
  get: <T = Record<string, unknown>>(...params: unknown[]) => T | undefined;
  all: <T = Record<string, unknown>>(...params: unknown[]) => T[];
}

export interface SqliteDatabase {
  readonly driverName: 'better-sqlite3' | 'node:sqlite';
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  transaction: <T>(fn: () => T) => T;
  close: () => void;
}

export function openSqliteDatabase(dbPath: string): SqliteDatabase {
  // Prefer maintained `better-sqlite3` in packaged Electron runtime
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const BetterSqlite3 = require('better-sqlite3');
    const db = new BetterSqlite3(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    return {
      driverName: 'better-sqlite3',
      exec: (sql: string) => {
        db.exec(sql);
      },
      prepare: (sql: string): SqliteStatement => {
        const stmt = db.prepare(sql);
        return {
          run: (...params: unknown[]) => stmt.run(...params),
          get: <T = Record<string, unknown>>(...params: unknown[]) => stmt.get(...params) as T | undefined,
          all: <T = Record<string, unknown>>(...params: unknown[]) => stmt.all(...params) as T[],
        };
      },
      transaction: <T>(fn: () => T): T => {
        const tx = db.transaction(fn);
        return tx();
      },
      close: () => {
        db.close();
      },
    };
  } catch {
    // Fallback to Node 22+ built-in SQLite (`node:sqlite`)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');

    let txDepth = 0;

    return {
      driverName: 'node:sqlite',
      exec: (sql: string) => {
        db.exec(sql);
      },
      prepare: (sql: string): SqliteStatement => {
        const stmt = db.prepare(sql);
        return {
          run: (...params: unknown[]) => stmt.run(...params),
          get: <T = Record<string, unknown>>(...params: unknown[]) => stmt.get(...params) as T | undefined,
          all: <T = Record<string, unknown>>(...params: unknown[]) => stmt.all(...params) as T[],
        };
      },
      transaction: <T>(fn: () => T): T => {
        const isOuter = txDepth === 0;
        const savepoint = `sp_${txDepth}`;
        txDepth += 1;
        try {
          if (isOuter) {
            db.exec('BEGIN IMMEDIATE;');
          } else {
            db.exec(`SAVEPOINT ${savepoint};`);
          }
          const result = fn();
          if (isOuter) {
            db.exec('COMMIT;');
          } else {
            db.exec(`RELEASE SAVEPOINT ${savepoint};`);
          }
          return result;
        } catch (err) {
          try {
            if (isOuter) {
              db.exec('ROLLBACK;');
            } else {
              db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
            }
          } catch {
            // ignore rollback error
          }
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      close: () => {
        db.close();
      },
    };
  }
}
