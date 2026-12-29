import { DurableObject } from "cloudflare:workers";
import template from "../engine/template.bin";
import type { PgBindings } from "./bindings";
import { decodeDelta, type Delta, type PageRange } from "./delta";
import { MigrationNote } from "./migrations";
import type { RecoveryPoint } from "./recovery-points";
import type { RestoreNote, TimeTravel } from "./restore";
import { FOLD_LIMITS, MAIN_WRITER } from "./settings";
import { DurableSql } from "./sql";
import { type PullCursor, VersionLog } from "./version-log";
import type { Writer } from "./writer";

const TEMPLATE_EPOCH = 0;
const KEEP_NOTHING = { above: 0, keep: 0 };

async function readTemplate(): Promise<Delta> {
  const unzipped = new Blob([template]).stream().pipeThrough(new DecompressionStream("gzip"));
  return decodeDelta(new Uint8Array(await new Response(unzipped).arrayBuffer()));
}

/** The database's durable truth. A commit exists once `publish` returns. */
export class PageStore extends DurableObject<PgBindings> {
  private log: VersionLog;
  private sql: DurableSql;
  private migrationNote: MigrationNote;
  private folding = false;
  private restoring = false;

  constructor(ctx: DurableObjectState, env: PgBindings) {
    super(ctx, env);
    this.sql = new DurableSql(ctx.storage);
    this.log = new VersionLog(this.sql);
    this.migrationNote = new MigrationNote(this.sql);
    ctx.blockConcurrencyWhile(async () => {
      if (this.log.head() === 0) {
        this.log.publish(TEMPLATE_EPOCH, 0, await readTemplate());
        this.log.fold(KEEP_NOTHING);
      }
      // Before anyone is answered: a rewound store does not know that it was, and would reuse version numbers.
      const note = await this.noteKeeper().restoreNote();
      if (note) this.log.resumeAs(note.version, note.epoch, Date.now());
    });
  }

  acquireEpoch() {
    this.refuseWhileRestoring();
    return this.log.acquireEpoch();
  }

  /** Sends part of a large commit ahead of `publish`, which completes it. */
  stage(epoch: number, base: number, part: Delta) {
    this.refuseWhileRestoring();
    this.log.stage(epoch, base, part);
  }

  /** With `mark`, also returns the way back to just before this commit. */
  async publish(epoch: number, base: number, delta: Delta, mark = false) {
    // `wrangler dev` has no bookmarks. A commit must not fail for that.
    const before = mark ? await this.recoveryPoint().catch(() => undefined) : undefined;
    this.refuseWhileRestoring();
    const version = this.log.publish(epoch, base, delta);
    this.foldSoon();
    return { version, before };
  }

  /** From a writer that another has replaced, the note could be about commits that a restore has undone. */
  noteMigrations(epoch: number, hashes: string[]) {
    this.refuseWhileRestoring();
    if (epoch === this.log.epoch()) this.migrationNote.write(hashes);
  }

  /** The newest version, if it is known to have these migrations. */
  versionWith(hashes: string[]) {
    return this.migrationNote.covers(hashes) ? this.log.head() : undefined;
  }

  /** The way back to the present state. */
  async recoveryPoint(): Promise<RecoveryPoint> {
    const until = Date.now();
    return { since: this.log.headTime() ?? until, until, bookmark: await this.bookmark() };
  }

  pull(after: number, cursor?: PullCursor, catalogsOnly?: boolean) {
    return this.log.pull(after, cursor, catalogsOnly);
  }

  readPages(version: number, ranges: PageRange[]) {
    return this.log.readPages(version, ranges);
  }

  stats() {
    return { ...this.log.stats(), bytes: this.ctx.storage.sql.databaseSize, rowsWritten: this.sql.rowsWritten };
  }

  /** Marks this moment, to `restore` to it later. */
  bookmark() {
    return this.timeTravel.getCurrentBookmark();
  }

  /** Restarts this object with its older contents, so on success the caller gets an error. See `Writer.restore`. */
  async restore(id: string, bookmark: string) {
    this.restoring = true;
    try {
      const note: RestoreNote = { id, version: this.log.head() + 1, epoch: this.log.epoch() + 1 };
      await this.noteKeeper().keepRestoreNote(note);
      const undo = await this.timeTravel.onNextSessionRestoreBookmark(bookmark);
      await this.noteKeeper().keepRestoreNote({ ...note, undo });
    } finally {
      this.restoring = false;
    }
    this.ctx.abort("restoring an older version");
  }

  protected get timeTravel(): TimeTravel {
    return this.ctx.storage;
  }

  private noteKeeper() {
    return this.env.PG_WRITER.getByName(`${this.ctx.id.name}/${MAIN_WRITER}`) as DurableObjectStub<Writer>;
  }

  private refuseWhileRestoring() {
    if (this.restoring) throw new Error("the database is being restored");
  }

  /** After the reply, so that no commit waits for it. */
  private foldSoon() {
    if (this.folding || !this.log.isFoldDue(FOLD_LIMITS)) return;
    this.folding = true;
    const fold = async () => {
      await scheduler.wait(0);
      this.folding = false;
      this.log.fold(FOLD_LIMITS);
    };
    this.ctx.waitUntil(fold());
  }
}
