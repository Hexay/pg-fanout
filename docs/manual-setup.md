# Manual setup

What `npx pg-fanout init` does, for when it cannot edit your project.

1. Export the three Durable Objects from your Worker's main file:

   ```ts
   export { PgReader, PgStore, PgWriter } from "pg-fanout";
   ```

2. Add the bindings and classes to your wrangler configuration.

   `wrangler.jsonc`:

   ```jsonc
   "durable_objects": {
     "bindings": [
       { "name": "PG_STORE", "class_name": "PgStore" },
       { "name": "PG_WRITER", "class_name": "PgWriter" },
       { "name": "PG_READER", "class_name": "PgReader" }
     ]
   },
   "migrations": [{ "tag": "pg-fanout-1", "new_sqlite_classes": ["PgStore", "PgWriter", "PgReader"] }]
   ```

   `wrangler.toml`:

   ```toml
   [[durable_objects.bindings]]
   name = "PG_STORE"
   class_name = "PgStore"

   [[durable_objects.bindings]]
   name = "PG_WRITER"
   class_name = "PgWriter"

   [[durable_objects.bindings]]
   name = "PG_READER"
   class_name = "PgReader"

   [[migrations]]
   tag = "pg-fanout-1"
   new_sqlite_classes = ["PgStore", "PgWriter", "PgReader"]
   ```

If your configuration declares Durable Objects under
[`exports`](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), add the classes
there instead of `migrations`, each as `{ "type": "durable-object", "storage": "sqlite" }`. A Worker cannot use both.

Environments (`env.staging` and so on) do not inherit bindings, so repeat `durable_objects` in each.

These `migrations` belong to Cloudflare and are about classes. They have nothing to do with the `migrations` option of
`connect`, which is about your tables.
