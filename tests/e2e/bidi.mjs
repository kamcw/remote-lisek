import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { FIREFOX, Mcp, until } from "./lib.mjs";
import { shared } from "./suite.mjs";

/** Counts processes whose command line mentions the directory of the test. */
function processes(home) {
  const script = `@(Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine -like "*$env:LISEK_HOME*" }).Count`;
  return Number(execFileSync("pwsh", ["-NoProfile", "-Command", script], { env: { ...process.env, LISEK_HOME: home } }));
}

export default async function test({ program, home, site, engine, check }) {
  const env = { REMOTE_LISEK_HOME: home };
  const args = ["--engine", "bidi", "--headless", "--firefox", FIREFOX];
  const mcp = new Mcp(program, args, env);
  const { tabId, open, find } = await shared({ mcp, site, home, engine, check });

  await check("javascript", async () => {
    const run = async (code) => (await mcp.raw("javascript", { tabId, code })).text;
    await open("/form");
    assert.equal(await run("1 + 1"), "2");
    assert.equal(await run("({ a: [1, null, 'x'] })"), '{"a":[1,null,"x"]}');
    assert.equal(await run("await Promise.resolve(7)"), "7");
    assert.equal(await run("const x = await Promise.resolve(8); return x"), "8");
    assert.equal(await run("typeof remoteLisek"), "undefined");
    assert.ok((await mcp.raw("javascript", { tabId, code: "throw new Error('boom')" })).text.includes("boom"));
  });

  await check("dialogs are dismissed and reported", async () => {
    await open("/dialog");
    const { text } = await mcp.call("computer", { tabId, action: "left_click", ref: await find("ask", "Ask") });
    assert.ok(text.includes("Sure?"), text);
    assert.ok((await mcp.call("tabs_context")).text.includes("answer false"));
  });

  await check("two servers use separate browsers", async () => {
    const other = new Mcp(program, args, env, "other");
    const { text } = await other.call("tabs_context");
    assert.ok(!text.includes(site.url), text);
    await other.close();
  });

  await check("no browser survives a killed server", async () => {
    assert.ok(processes(home) > 0);
    mcp.child.kill("SIGKILL");
    await mcp.exited;
    await until("firefox to end", () => processes(home) === 0, 8000);
  });
}
