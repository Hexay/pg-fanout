/** A time, or a bookmark, in the past 30 days. */
export type RestorePoint = Date | string;

/** What Durable Object storage offers for this. Replaced in local tests, where workerd has no history. */
export type TimeTravel = Pick<DurableObjectStorage, "getCurrentBookmark" | "onNextSessionRestoreBookmark">;

/**
 * Written down outside the store, whose own memory of the restore is rewound with everything else.
 * The restored database continues as `version`, which is above every version that was lost.
 */
export interface RestoreNote {
  id: string;
  version: number;
  epoch: number;
  /** Bookmark of the moment before the restore. Missing if the restore may not have been set in motion. */
  undo?: string;
}
