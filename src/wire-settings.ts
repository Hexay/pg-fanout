import type { PGlite } from "@electric-sql/pglite";

type Settings = Map<string, string>;
/** What one connection changed. `null`: it reset the setting to its default. */
export type OwnSettings = Map<string, string | null>;

/** The role comes last: it may not be allowed to change the others. */
const CURRENT = `
  select name, setting from pg_settings where source = 'session'
  union all select name, current_setting(name) from unnest(array['session_authorization', 'role']) name`;
const REPORTED = [
  "server_version", "server_encoding", "client_encoding", "DateStyle", "IntervalStyle", "TimeZone", "integer_datetimes",
  "standard_conforming_strings", "application_name", "is_superuser", "session_authorization", "in_hot_standby",
  "default_transaction_read_only", "search_path", "scram_iterations",
];

const quoted = (name: string) => name.split(".").map((part) => `"${part.replaceAll('"', '""')}"`).join(".");

async function current(pg: PGlite): Promise<Settings> {
  const { rows } = await pg.query<{ name: string; setting: string }>(CURRENT);
  return new Map(rows.map(({ name, setting }) => [name, setting]));
}

async function change(pg: PGlite, settings: OwnSettings) {
  for (const [name, value] of settings) {
    if (value === null) await pg.exec(`reset ${quoted(name)}`);
    else await pg.query("select set_config($1, $2, false)", [name, value]);
  }
}

/** What a client is told about the server when it connects. */
export async function reportedSettings(pg: PGlite) {
  const { rows } = await pg.query<{ name: string; value: string }>("select name, current_setting(name) as value from unnest($1::text[]) name", [REPORTED]);
  return rows;
}

/**
 * All connections share one Postgres session, but a `SET` must only affect the connection that ran it: pg_dump, for one,
 * empties search_path. So each connection's settings are put in place before its turn, and taken out before the next.
 */
export class SettingsSwitch {
  private pg: PGlite;
  private shared?: Settings;
  private active?: OwnSettings;

  constructor(pg: PGlite) {
    this.pg = pg;
  }

  async enter(own: OwnSettings) {
    if (this.active === own) return;
    await this.leave();
    this.shared ??= await current(this.pg);
    this.active = own;
    await change(this.pg, own);
  }

  /** Call this when something other than a connection may change settings. */
  forgetShared() {
    this.shared = undefined;
  }

  async leave() {
    const { active, shared } = this;
    if (!active || !shared) return;
    this.active = undefined;
    const now = await current(this.pg);
    active.clear();
    for (const [name, value] of now) if (shared.get(name) !== value) active.set(name, value);
    for (const name of shared.keys()) if (!now.has(name)) active.set(name, null);
    await change(this.pg, new Map([...active.keys()].reverse().map((name) => [name, shared.get(name) ?? null])));
  }
}
