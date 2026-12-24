import type { Api, Reply } from "./server.ts";

const ACCOUNTS = 200;
const OPENING_BALANCE = 1000;
const random = (n: number) => Math.floor(Math.random() * n);

const SETUP = `
  create table account (id int primary key, balance int not null);
  insert into account select g, ${OPENING_BALANCE} from generate_series(0, ${ACCOUNTS - 1}) g;
  create table ledger (seq int primary key, token text unique, src int, dst int, amount int);
  create table churn (id int primary key, pad text);
  insert into churn select g, repeat('x', 400) from generate_series(1, 2000) g;`;

// `wrong` recomputes every balance from the ledger, so losing either side of a transfer shows up.
const CHECK = `
  select (select count(*)::int from ledger) as n, (select coalesce(max(seq), 0) from ledger) as top,
    (select sum(balance)::int from account) as total,
    (select count(*)::int from account a left join (
        select id, sum(moved) as moved from (select dst as id, amount as moved from ledger union all select src, -amount from ledger) m group by id
      ) l using (id) where balance <> ${OPENING_BALANCE} + coalesce(moved, 0)) as wrong,
    (select count(*)::int from churn) as churn, (select sum(length(pad))::int from churn) as pad`;
const CHECK_BY_INDEX = `set enable_seqscan = off; ${CHECK}`;
const CHECK_BY_SCAN = `set enable_indexscan = off; set enable_indexonlyscan = off; set enable_bitmapscan = off; set enable_seqscan = on; ${CHECK}`;

const MAINTENANCE = [
  "vacuum", "vacuum full ledger", "reindex table account", "checkpoint", "analyze",
  "update churn set pad = repeat(chr(97 + (random() * 25)::int), 400) where id % 5 = 0",
];

/** Bank transfers against one database, plus every rule a correct system must obey. */
export class Bank {
  violations: string[] = [];
  acked = new Map<string, number>();
  attempted = 0;
  reads = 0;
  readErrors: string[] = [];
  writeMs: number[] = [];
  refreshMs: number[] = [];
  warmReadMs: number[] = [];
  publishedPages: number[] = [];
  private server: Api;
  private db: string;
  private ackedVersion = 0;
  private ackedTop = 0;
  private topAtVersion = new Map<number, number>();
  private readerVersion = new Map<string, number>();

  constructor(server: Api, db: string) {
    this.server = server;
    this.db = db;
  }

  async setup() {
    const reply = await this.server.post(`${this.db}/w1`, SETUP);
    if (!reply.ok) throw new Error(`setup failed: ${reply.body.error}`);
  }

  async transfer(writer: string) {
    const token = `${this.db}-${++this.attempted}`;
    const [src, dst, amount] = [random(ACCOUNTS), random(ACCOUNTS), random(50)];
    const reply = await this.server.post(`${this.db}/${writer}`, `
      begin;
      update account set balance = balance - ${amount} where id = ${src};
      update account set balance = balance + ${amount} where id = ${dst};
      insert into ledger select coalesce(max(seq), 0) + 1, '${token}', ${src}, ${dst}, ${amount} from ledger;
      commit;
      select max(seq) as top from ledger`);
    if (!reply.ok) return false;
    const { version, rows, publishedPages } = reply.body;
    this.acked.set(token, rows[0].top);
    this.ackedTop = Math.max(this.ackedTop, rows[0].top);
    this.recordTop(version, rows[0].top, writer);
    this.ackedVersion = Math.max(this.ackedVersion, version);
    this.writeMs.push(reply.ms);
    this.publishedPages.push(publishedPages);
    return true;
  }

  maintain(writer: string) {
    return this.server.post(`${this.db}/${writer}`, MAINTENANCE[random(MAINTENANCE.length)]);
  }

  /** `fresh` asks for everything acknowledged so far, so it must also see it. */
  async check(reader: string, fresh: boolean) {
    const [atLeast, mustSee] = [fresh ? this.ackedVersion : 0, fresh ? this.ackedTop : 0];
    const sql = Math.random() < 0.5 ? CHECK_BY_INDEX : CHECK_BY_SCAN;
    const reply = await this.server.post(`${this.db}/${reader}?atLeast=${atLeast}`, sql);
    if (!reply.ok) return void this.readErrors.push(String(reply.body.error));
    this.reads++;
    this.judge(reader, reply, mustSee);
  }

  /** Every acknowledged transfer exists exactly once, whatever was killed along the way. */
  async checkDurability(reader: string) {
    const reply = await this.server.post(`${this.db}/${reader}?atLeast=${this.ackedVersion}`, "select token, seq from ledger");
    if (!reply.ok) return void this.violations.push(`final read failed: ${reply.body.error}`);
    const stored = new Map(reply.body.rows.map((row: { token: string; seq: number }) => [row.token, row.seq]));
    for (const [token, seq] of this.acked) if (stored.get(token) !== seq) this.violations.push(`acknowledged ${token} lost or moved`);
    return stored.size;
  }

  private judge(reader: string, { ms, body }: Reply, mustSee: number) {
    const { version, refreshed } = body;
    const { n, top, total, wrong, churn, pad } = body.rows[0];
    const where = `${reader} at version ${version}`;
    if (n !== top) this.violations.push(`${where}: ${n} ledger rows but top seq ${top}`);
    if (total !== ACCOUNTS * OPENING_BALANCE) this.violations.push(`${where}: total ${total}`);
    if (wrong) this.violations.push(`${where}: ${wrong} balances disagree with the ledger`);
    if (churn !== 2000 || pad !== 2000 * 400) this.violations.push(`${where}: churn ${churn}/${pad}`);
    if (top < mustSee) this.violations.push(`${where}: sees seq ${top}, but ${mustSee} was acknowledged`);
    if (version < (this.readerVersion.get(reader) ?? 0)) this.violations.push(`${where}: went back in time`);
    this.readerVersion.set(reader, version);
    this.recordTop(version, top, reader);
    (refreshed ? this.refreshMs : this.warmReadMs).push(ms);
  }

  private recordTop(version: number, top: number, who: string) {
    const known = this.topAtVersion.get(version);
    if (known !== undefined && known !== top) this.violations.push(`${who}: version ${version} has seq ${top}, others saw ${known}`);
    this.topAtVersion.set(version, top);
  }
}
