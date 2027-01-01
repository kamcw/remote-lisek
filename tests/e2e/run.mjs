/**
 * End-to-end tests: node tests/e2e/run.mjs [bidi|extension] [program]
 *
 * The release build is tested by default, so it has to be up to date. Both engines run at the same time, each with its own temporary profile. The
 * regular profile of Firefox and its native messaging hosts are not touched.
 */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { ROOT, serve } from "./lib.mjs";

const [only = "all", program = path.join(ROOT, "target/release/remote-lisek.exe")] = process.argv.slice(2);
const base = path.join(ROOT, ".claude/e2e-runs", String(process.pid));
const site = await serve();
let failures = 0;

async function run(engine) {
  const home = path.join(base, engine);
  await mkdir(home, { recursive: true });
  const check = async (name, test) => {
    const start = performance.now();
    try {
      await test();
      console.log(`ok   ${engine}: ${name} (${Math.round(performance.now() - start)} ms)`);
    } catch (error) {
      failures++;
      console.log(`FAIL ${engine}: ${name}\n     ${error.stack.split("\n").slice(0, 12).join("\n     ")}`);
    }
  };
  const { default: test } = await import(`./${engine}.mjs`);
  await check("completed", () => test({ program, home, site, engine, check }));
}

const watchdog = setTimeout(() => {
  console.log("FAIL the run did not finish in time");
  process.exit(1);
}, 100_000);
await Promise.all(["bidi", "extension"].filter((engine) => only === "all" || only === engine).map(run));
clearTimeout(watchdog);
site.close();
await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
