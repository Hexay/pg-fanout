// Adds pg-fanout's Durable Objects to the text of a wrangler configuration, leaving everything else as it is.
import jsonc from "jsonc-parser";

const BINDINGS = { PG_STORE: "PgStore", PG_WRITER: "PgWriter", PG_READER: "PgReader" };
const CLASSES = Object.values(BINDINGS);

export const TOML_SNIPPET = `${Object.entries(BINDINGS).map(([name, className]) => `[[durable_objects.bindings]]\nname = "${name}"\nclass_name = "${className}"\n`).join("\n")}
[[migrations]]
tag = "pg-fanout-1"
new_sqlite_classes = [${CLASSES.map((name) => `"${name}"`).join(", ")}]
`;

/** Something only the user can sort out. */
export class CannotEdit extends Error {}

const durableObjects = (scope) => Object.entries(scope.exports ?? {}).filter(([, entry]) => entry?.type === "durable-object").map(([name]) => name);
const migrated = (scope) => (scope.migrations ?? []).flatMap(({ new_sqlite_classes = [], renamed_classes = [] }) => [...new_sqlite_classes, ...renamed_classes.map(({ to }) => to)]);

function unusedTag(migrations) {
  const tags = new Set(migrations.map(({ tag }) => tag));
  for (let n = 1; ; n++) if (!tags.has(`pg-fanout-${n}`)) return `pg-fanout-${n}`;
}

/** Bindings are not inherited by environments. Class declarations are, unless an environment has its own. */
function editScope(scope, path, set) {
  const changes = [];
  const where = path.length ? ` (${path.join(".")})` : "";
  const bound = scope.durable_objects?.bindings ?? [];
  const added = [];
  for (const [name, class_name] of Object.entries(BINDINGS)) {
    const existing = bound.find((binding) => binding.name === name);
    if (existing && existing.class_name !== class_name) throw new CannotEdit(`the binding ${name}${where} is already used for the class ${existing.class_name}`);
    if (existing) continue;
    set([...path, "durable_objects", "bindings", bound.length + added.length], { name, class_name });
    added.push(name);
  }
  if (added.length) changes.push(`Durable Object bindings${where}: ${added.join(", ")}`);

  const usesExports = durableObjects(scope).length > 0;
  if (path.length && !usesExports && !scope.migrations) return changes;
  const declared = usesExports ? durableObjects(scope) : migrated(scope);
  const undeclared = CLASSES.filter((name) => !declared.includes(name));
  if (!undeclared.length) return changes;
  if (usesExports) for (const name of undeclared) set([...path, "exports", name], { type: "durable-object", storage: "sqlite" });
  else set([...path, "migrations", scope.migrations?.length ?? 0], { tag: unusedTag(scope.migrations ?? []), new_sqlite_classes: undeclared });
  changes.push(`Durable Object classes${where}: ${undeclared.join(", ")}`);
  return changes;
}

function editJson(text) {
  const errors = [];
  const config = jsonc.parse(text, errors, { allowTrailingComma: true });
  if (errors.length || typeof config !== "object" || !config) throw new CannotEdit("it is not valid JSON");
  const formattingOptions = { insertSpaces: !/^\t/m.test(text), tabSize: /^( +)\S/m.exec(text)?.[1].length ?? 2, eol: text.includes("\r\n") ? "\r\n" : "\n" };
  let edited = text;
  const set = (path, value) => {
    edited = jsonc.applyEdits(edited, jsonc.modify(edited, path, value, { isArrayInsertion: typeof path.at(-1) === "number", formattingOptions }));
  };
  const changes = editScope(config, [], set);
  for (const [name, scope] of Object.entries(config.env ?? {})) changes.push(...editScope(scope, ["env", name], set));
  return { text: edited, changes, main: config.main, date: config.compatibility_date };
}

/** Only ever appends, which is right as long as nothing already there would have to be extended. */
function editToml(text) {
  const read = (key) => new RegExp(`^\\s*${key}\\s*=\\s*["'](.+?)["']`, "m").exec(text)?.[1];
  const [main, date] = [read("main"), read("compatibility_date")];
  const present = CLASSES.filter((name) => new RegExp(`^[^#\\n]*["']${name}["']`, "m").test(text));
  if (present.length === CLASSES.length) return { text, changes: [], main, date };
  const cannotAppend = [/^\s*\[\s*durable_objects\s*\]/m, /^\s*durable_objects\s*[.=]/m, /^\s*migrations\s*=/m, /^\s*\[+\s*env\s*\./m, /^\s*\[?\s*exports\s*[.=]/m];
  if (present.length || cannotAppend.some((pattern) => pattern.test(text))) throw new CannotEdit(`its Durable Object settings have to be extended by hand. What it needs:\n\n${TOML_SNIPPET}`);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { text: `${text.trimEnd()}\n\n${TOML_SNIPPET}`.replaceAll(/\r?\n/g, eol), changes: [`Durable Object bindings: ${Object.keys(BINDINGS).join(", ")}`, `Durable Object classes: ${CLASSES.join(", ")}`], main, date };
}

export const editConfig = (file, text) => (file.endsWith(".toml") ? editToml(text) : editJson(text));
