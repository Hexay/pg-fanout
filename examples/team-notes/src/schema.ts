import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const notes = pgTable("notes", {
  id: serial().primaryKey(),
  body: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Note = typeof notes.$inferSelect;

/** Safe to run again. */
export const MIGRATION = `
  create table if not exists notes (
    id serial primary key,
    body text not null,
    created_at timestamptz not null default now()
  )`;
