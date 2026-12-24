import { asBytes, type Sql, type SqlValue } from "../src/sql.ts";

const TABLES = "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'";

/** Copies every table, and returns a function that puts them all back: point-in-time recovery for tests. */
export function rememberAll(sql: Sql) {
  const tables = sql.exec(TABLES).map(({ name, sql: create }) => ({ name: String(name), create: String(create), rows: sql.exec(`SELECT * FROM ${name}`) }));
  return (target: Sql) =>
    target.transaction(() => {
      for (const { name } of target.exec(TABLES)) target.exec(`DROP TABLE ${name}`);
      for (const { name, create, rows } of tables) {
        target.exec(create);
        for (const row of rows) {
          const values = Object.values(row).map((value) => (typeof value === "object" && value ? asBytes(value) : value)) as SqlValue[];
          target.exec(`INSERT INTO ${name} VALUES (${values.map(() => "?")})`, ...values);
        }
      }
    });
}
