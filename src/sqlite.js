import { inIsolatedHome } from './fsutil.js';

/** 读取活动 SQLite 库时保留 WAL 可见性，不创建库或修改数据。 */
export async function openReadOnly(file) {
  if (!inIsolatedHome(file)) throw new Error('SQLite 文件不在 SESSION_LENS_HOME 隔离目录内');
  let db;
  if (process.versions.bun) {
    const { Database } = await import('bun:sqlite');
    const raw = new Database(file, { readonly: true });
    const statements = [];
    db = {
      exec: (sql) => raw.exec(sql),
      prepare(sql) {
        const stmt = raw.prepare(sql);
        statements.push(stmt);
        return stmt;
      },
      close() {
        // Bun 的 close 不会释放存活的 statement；Windows 上会残留文件锁。
        try { for (const stmt of statements) stmt.finalize(); }
        finally { statements.length = 0; raw.close(); }
      },
    };
  } else {
    let DatabaseSync;
    try { ({ DatabaseSync } = await import('node:sqlite')); }
    catch { throw new Error('读取 SQLite 需要 Node.js ≥ 22.13 或 Bun'); }
    db = new DatabaseSync(file, { readOnly: true });
  }
  try {
    db.exec('PRAGMA query_only = ON');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
