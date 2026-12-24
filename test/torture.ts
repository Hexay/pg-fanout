import { setTimeout as sleep } from "node:timers/promises";
import { Bank } from "./bank.ts";
import { Server } from "./server.ts";

const SECONDS = Number(process.env.SECONDS ?? 35);
/** Runs just this scenario. */
const ONLY = process.env.ONLY;
/** `d1` fetches table pages on demand. */
const READERS = ["r1", "r2", "d1"];
const PORTS = { objects: 8811, process: 8812 };
const CRASH_POINTS = ["before-publish", "during-publish", "after-publish", "after-apply"];

/** What a client sees when the object or process it was talking to is killed. Anything else is a bug. */
const KILLED = /crash: |fetch failed|terminated|ECONNRESET|other side closed/;

const pick = <T>(items: T[]) => items[Math.floor(Math.random() * items.length)]!;
const percentile = (values: number[], p: number) =>
  values.length ? Math.round([...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)]!) : "-";

interface Scenario {
  name: string;
  server: Server;
  writers?: string[];
  /** Runs alongside the load until `until`. */
  chaos?: (db: string, until: number) => Promise<number>;
  expectViolations?: boolean;
}

async function run({ name, server, writers = ["w1"], chaos, expectViolations = false }: Scenario) {
  if (ONLY && ONLY !== name) return true;
  const bank = new Bank(server, name);
  await bank.setup();
  const until = Date.now() + SECONDS * 1000;
  const during = async (step: () => Promise<unknown>) => {
    while (Date.now() < until) await step();
  };
  const [kills] = await Promise.all([
    chaos?.(name, until) ?? 0,
    during(() => (Math.random() < 0.05 ? bank.maintain(pick(writers)) : bank.transfer(pick(writers)))),
    ...READERS.map((reader) => during(async () => {
      await bank.check(reader, Math.random() < 0.5);
      await sleep(20);
    })),
  ]);
  // The control must be caught by the data checks themselves, not by a reader that fails to boot.
  const caught = bank.violations.length;
  const unexplained = bank.readErrors.filter((line) => !KILLED.test(line));
  const stored = await bank.checkDurability("r1");
  const passed = expectViolations ? caught > 0 : bank.violations.length + unexplained.length === 0 && bank.reads > 0;
  console.log(
    `${passed ? "PASS" : "FAIL"} ${name}: ${kills} kills; ${bank.attempted} transfers tried, ${bank.acked.size} acknowledged, ${stored} stored; ` +
      `${bank.reads} reads ok, ${bank.readErrors.length} read errors (${unexplained.length} unexplained); ${bank.violations.length} violations\n` +
      `     p50/p95 ms: write ${percentile(bank.writeMs, 0.5)}/${percentile(bank.writeMs, 0.95)}, ` +
      `refresh+read ${percentile(bank.refreshMs, 0.5)}/${percentile(bank.refreshMs, 0.95)}, ` +
      `warm read ${percentile(bank.warmReadMs, 0.5)}/${percentile(bank.warmReadMs, 0.95)}; ` +
      `pages/commit ${percentile(bank.publishedPages, 0.5)}/${percentile(bank.publishedPages, 0.95)}`,
  );
  for (const line of [...new Set(bank.violations)].slice(0, 4)) console.log(`     violation: ${line}`);
  for (const line of [...new Set(unexplained)].slice(0, 3)) console.log(`     unexplained read error: ${line.slice(0, 160)}`);
  return passed;
}

const objects = new Server(PORTS.objects);
const wholeProcess = new Server(PORTS.process);

const crashObjects = async (db: string, until: number) => {
  let kills = 0;
  for (; Date.now() < until; await sleep(200 + Math.random() * 900)) {
    if (Math.random() < 0.25) await objects.post(`${db}/${pick(READERS)}/crash`);
    else if (Math.random() < 0.4) await objects.post(`${db}/w1/crash`);
    else await objects.post(`${db}/w1/crash?at=${pick(CRASH_POINTS)}`);
    kills++;
  }
  return kills;
};

const killProcess = async (_db: string, until: number) => {
  let kills = 0;
  while (Date.now() < until) {
    await sleep(2500 + Math.random() * 2500);
    await wholeProcess.kill();
    await wholeProcess.start();
    kills++;
  }
  return kills;
};

try {
  await Promise.all([objects.start(), wholeProcess.start()]);
  const results = await Promise.all([
    run({ name: "steady", server: objects }),
    run({ name: "crashing-objects", server: objects, chaos: crashObjects }),
    run({ name: "rival-writers", server: objects, writers: ["w1", "w2"] }),
    run({ name: "sigkill-workerd", server: wholeProcess, chaos: killProcess }),
    run({
      name: "sabotaged-control", server: objects, expectViolations: true,
      chaos: async (db) => {
        await sleep(2000);
        await objects.post(`${db}/r1/sabotage`);
        return 0;
      },
    }),
  ]);
  process.exitCode = results.every(Boolean) ? 0 : 1;
} finally {
  await Promise.all([objects.dispose(), wholeProcess.dispose()]);
}
