import type { PgBindings } from "../src/bindings";
import type { TimeTravel } from "../src/restore";
import { DurableSql } from "../src/sql";
import { PageStore as Store } from "../src/store";
import { rememberAll } from "./rewind";

/** Each is a copy of a whole database, so a long run must drop old ones. */
const MOMENTS_KEPT = 30;

/** Outlive the objects, but not workerd itself. */
const moments = new Map<string, ReturnType<typeof rememberAll>>();
const pending = new Map<string, string>();
let remembered = 0;

function rewindIfAsked(ctx: DurableObjectState) {
  const bookmark = pending.get(ctx.id.toString());
  if (bookmark) moments.get(bookmark)!(new DurableSql(ctx.storage));
  pending.delete(ctx.id.toString());
}

/** The store, with a stand-in for point-in-time recovery when run by `Server`: local workerd keeps no history. */
export class PageStore extends Store {
  constructor(ctx: DurableObjectState, env: PgBindings & Env) {
    rewindIfAsked(ctx);
    super(ctx, env);
  }

  protected override get timeTravel(): TimeTravel {
    if ((this.env as PgBindings & Env).API_TOKEN !== "local-test-token") return super.timeTravel;
    const remember = async () => {
      const bookmark = `local-${remembered++}`;
      moments.set(bookmark, rememberAll(new DurableSql(this.ctx.storage)));
      if (moments.size > MOMENTS_KEPT) moments.delete(moments.keys().next().value!);
      return bookmark;
    };
    return {
      getCurrentBookmark: remember,
      onNextSessionRestoreBookmark: async (bookmark) => {
        if (!moments.has(bookmark)) throw new Error("no such bookmark");
        const undo = await remember();
        pending.set(this.ctx.id.toString(), bookmark);
        return undo;
      },
    };
  }
}
