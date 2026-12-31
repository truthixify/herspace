import { DatabaseSync } from 'node:sqlite';
const run = DatabaseSync.prototype.exec;
if (process.argv[2] === '--recover')
  DatabaseSync.prototype.exec = function (sql) {
    const result = run.call(this, sql);
    if (
      sql.includes('ALTER TABLE consent_events ADD COLUMN terms_json') &&
      this.isTransaction &&
      String(
        this.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get().file,
      ).startsWith(process.env.HERSPACE_DB_PATH + '.restoring-')
    )
      process.kill(process.pid, 'SIGKILL');
    return result;
  };
