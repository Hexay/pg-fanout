import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const notes = pgTable("notes", {
  id: serial().primaryKey(),
  body: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Note = typeof notes.$inferSelect;

/** Oldest first. To change the tables, add to the end. */
export const migrations = [
  `create table if not exists notes (
    id serial primary key,
    body text not null,
    created_at timestamptz not null default now()
  )`,
];
