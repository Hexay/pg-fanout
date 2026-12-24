export const MB = 1024 * 1024;

/** The writer that `connect()` uses, and that keeps the note about a restore. */
export const MAIN_WRITER = "w";

/** Tells the writer which password a connection must give. */
export const PASSWORD_HEADER = "x-pg-fanout-password";

/** Bounds reader recovery: a reader replays at most this much WAL when it boots. */
export const CHECKPOINT_AFTER_WAL_BYTES = 1 * MB;

/** One RPC can carry 32 MiB, so larger commits are sent in parts. */
export const PAGES_PER_CALL = 2048;
/** A writer holds a whole commit in memory, next to Postgres. */
export const LARGEST_COMMIT_PAGES = 8000;

/** How much recent history the store keeps as whole commits. Folding less often merges more rewrites of a page. */
export const FOLD_LIMITS = { above: 12 * MB, keep: 4 * MB };

/** Without this, reading would mark pages dirty just to cache row visibility in them. */
export const READER_SETTINGS = ["wal_log_hints = on"];

/** Lets scans announce the pages they will need, so that one trip to the store gets many. */
export const ON_DEMAND_SETTINGS = ["effective_io_concurrency = 200", "recovery_prefetch = off"];

export const POSTGRES_SETTINGS = [
  "shared_buffers = 16MB",
  "work_mem = 2MB",
  "maintenance_work_mem = 8MB",
  "temp_buffers = 2MB",
  "wal_buffers = 1MB",
  "min_wal_size = 2MB",
  "max_wal_size = 8MB",
  // A commit is published atomically, so a page can never be torn.
  "full_page_writes = off",
  "synchronous_commit = on",
  "log_min_error_statement = panic",
  // V8's own stack runs out at about 600 kB of this one, and that kills Postgres instead of failing the query.
  "max_stack_depth = 400kB",
  // Recovery arms this timer, and the pending timer keeps a replaced Postgres in memory for 10 s.
  "log_startup_progress_interval = 0",
  "io_method = sync",
  // Where every page is at hand, announcing reads is only extra work.
  "effective_io_concurrency = 0",
];
