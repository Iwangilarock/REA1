import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec?(sql: string): Promise<unknown>;
}

async function findMigrationsDir(): Promise<string> {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, "db", "migrations");
    try {
      await access(candidate);
      return candidate;
    } catch {
      dir = dirname(dir);
    }
  }
  throw new Error("db/migrations not found");
}

const MIGRATIONS_DIR = await findMigrationsDir();

export async function migrate(db: Queryable): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
    if (db.exec) await db.exec(sql);
    else await db.query(sql);
  }
}

let cached: Promise<Queryable> | undefined;

export function getDb(): Promise<Queryable> {
  cached ??= connect();
  return cached;
}

async function connect(): Promise<Queryable> {
  const url = process.env.DATABASE_URL;
  let db: Queryable;
  if (url) {
    const pg = await import("pg");
    const pool = new pg.default.Pool({ connectionString: url });
    db = {
      async query<T>(sql: string, params?: unknown[]) {
        const res = await pool.query(sql, params);
        return { rows: res.rows as T[] };
      },
    };
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const pglite = new PGlite();
    db = {
      async query<T>(sql: string, params?: unknown[]) {
        const res = await pglite.query<T>(sql, params);
        return { rows: res.rows };
      },
      async exec(sql: string) {
        await pglite.exec(sql);
      },
    };
  }
  await migrate(db);
  return db;
}
