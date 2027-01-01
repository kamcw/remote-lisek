import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Driver, Mcp, ROOT, powershell, sleep, until } from "./lib.mjs";
import { shared } from "./suite.mjs";

const EXTENSION = "remote-lisek@kamcw.github.io";
const UUID = "6b0f3c52-95f7-4b0e-9d8e-2f1f5a7c1e44";
/** Differs from the real host, so an installed copy is never touched. */
const HOST = `remote_lisek_e2e_${process.pid}`;
const KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST}`;

/** Prepares a copy of the extension which looks for the host of the test. */
async function prepare(home, program) {
  const extension = path.join(home, "extension");
  await cp(path.join(ROOT, "extension"), extension, { recursive: true });
  const main = path.join(extension, "background/main.js");
  // The remote interface cannot open pages of an extension, so the copy opens its popup itself.
  const open = `browser.runtime.onInstalled.addListener(() => browser.tabs.create({ url: "/ui/popup.html" }));\n`;
  await writeFile(main, (await readFile(main, "utf8")).replace('"remote_lisek"', `"${HOST}"`) + open);
  const manifest = path.join(home, "host.json");
  const host = { name: HOST, description: "test", path: program, type: "stdio", allowed_extensions: [EXTENSION] };
  await writeFile(manifest, JSON.stringify(host));
  // Runs also when the watchdog ends the process.
  process.on("exit", () => spawnSync("reg", ["delete", KEY, "/f"]));
  execFileSync("reg", ["add", KEY, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"]);
  const profile = path.join(home, "profile");
  await mkdir(profile);
  await writeFile(
    path.join(profile, "user.js"),
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [EXTENSION]: UUID }))});
     user_pref("datareporting.policy.dataSubmissionEnabled", false);
     user_pref("browser.startup.homepage", "about:blank");`,
  );
  return { extension, profile };
}

export default async function test({ program, home, site, engine, check }) {
  const env = { REMOTE_LISEK_HOME: home };
  const { extension, profile } = await prepare(home, program);
  let driver;
  try {
    driver = await Driver.start(profile, env);
    await scenario({ driver, extension, program, home, site, engine, check, env });
  } finally {
    await driver?.close();
  }
}

async function scenario({ driver, extension, program, home, site, engine, check, env }) {
  await driver.call("webExtension.install", { extensionData: { type: "path", path: extension } });
  const isPopup = (item) => item.url === `moz-extension://${UUID}/ui/popup.html`;
  const user = (await until("the popup", async () => (await driver.contexts()).find(isPopup), 30_000)).context;
  const inPopup = (code) => driver.evaluate(user, code);
  const set = (values) => inPopup(`browser.storage.local.set(${JSON.stringify(values)}).then(() => 1)`);

  const prompts = async () => (await driver.contexts()).filter((item) => item.url.includes("/ui/prompt.html"));
  /** Answers the next question by operating its window. */
  const answer = async (button, { level, remember = false } = {}) => {
    const { context } = await until("a prompt", async () => (await prompts())[0]);
    const enabled = `!!document.querySelector("#title")?.textContent && !document.querySelector("#allow").disabled`;
    await until("an active prompt", () => driver.evaluate(context, enabled));
    const text = await driver.evaluate(context, "document.body.innerText");
    await driver
      .evaluate(
        context,
        `${level ? `document.querySelector('input[value=${level}]').checked = true;` : ""}
         document.querySelector("#remember").checked = ${remember};
         document.querySelector("#${button}").click(); 1`,
      )
      .catch(() => {});
    await until("the prompt to close", async () => !(await prompts()).some((item) => item.context === context));
    return text;
  };

  await check("no access before the user turns it on", async () => {
    const mcp = new Mcp(program, [], env);
    const { text, failed } = await mcp.raw("tabs_context");
    assert.ok(failed && text.includes("turn it on"), text);
    await mcp.close();
  });

  // The first access to the storage of a new profile can take long on a busy disk.
  const ready = `!document.querySelector("#enabled").disabled`;
  await until("the popup to be ready", () => inPopup(ready), 30_000);
  await inPopup(`document.querySelector("#enabled").click(); 1`);
  const instances = path.join(home, "instances");
  await until("the host", async () => (await readdir(instances).catch(() => [])).length === 1);

  const mcp = new Mcp(program, [], env, "first client");
  const origin = `http://127.0.0.1:${site.port}`;
  const inner = `http://localhost:${site.port}`;

  await check("the user decides about a connection and a site", async () => {
    const pending = mcp.raw("tabs_create", { url: `${site.url}/second` });
    assert.ok((await answer("allow")).includes("first client"));
    assert.ok((await answer("deny")).includes(origin));
    const refused = await pending;
    assert.ok(refused.failed && refused.text.includes("refused"), refused.text);
    const again = await mcp.raw("tabs_create", { url: `${site.url}/second` });
    assert.ok(again.failed, "a refusal lasts");
    assert.equal((await prompts()).length, 0);
  });

  await check("reading does not allow acting", async () => {
    const other = new Mcp(program, [], env, "reader");
    const pending = other.call("tabs_create", { url: `${site.url}/form` });
    await answer("allow");
    await answer("allow");
    const { tabId } = JSON.parse((await pending).text);
    const text = (await other.call("read_page", { tabId })).text;
    const ref = /button "Send order" \[(ref_\d+)\]/.exec(text)[1];
    const click = other.raw("computer", { tabId, action: "left_click", ref });
    await answer("deny");
    assert.ok((await click).failed);
    assert.ok(!(await other.call("tabs_context")).text.includes("trusted"));
    assert.ok((await mcp.raw("read_page", { tabId })).failed, "tabs of another session");
    await other.call("tabs_close", { tabId });
    await other.close();
  });

  await set({ grants: { [origin]: "act", [inner]: "act", "http://127.0.0.1:9": "read" }, askConnections: false });
  await sleep(100);
  const { tabId, open, read, find } = await shared({ mcp, site, home, engine, check });

  await check("a frame needs its own permission", async () => {
    await set({ grants: { [origin]: "act" } });
    await open("/frames");
    const text = await read();
    assert.ok(text.includes("no access") && !text.includes("Inner button"), text);
    const pending = mcp.raw("computer", { tabId, action: "left_click", coordinate: [100, 110] });
    assert.ok((await answer("deny")).includes(inner));
    assert.ok((await pending).failed);
    const shot = async () => {
      await open("/tinted");
      return (await mcp.call("computer", { tabId, action: "screenshot" })).images[0].data;
    };
    const hidden = [await shot(), await shot()];
    await set({ grants: { [origin]: "act", [inner]: "act" } });
    assert.ok(hidden[0] === hidden[1], "the frame is visible");
    assert.ok((await shot()) !== hidden[0], "an allowed frame is hidden");
  });

  await check("a cancelled call closes its question and has no effect", async () => {
    const other = new Mcp(program, [], env, "impatient");
    await set({ grants: {} });
    await other.ready;
    const cancel = other.abandon("tabs_create", { url: `${site.url}/second` });
    await until("a prompt", async () => (await prompts())[0]);
    cancel();
    await until("the prompt to close", async () => (await prompts()).length === 0);
    assert.ok((await other.call("tabs_context")).text.includes("no tabs"));
    const again = other.raw("tabs_create", { url: `${site.url}/second` });
    await answer("deny");
    assert.ok((await again).text.includes("refused"), "the cancellation is not a refusal");
    await other.close();
  });

  await check("a tab moved to another session leaves nothing to the first one", async () => {
    const [giver, taker] = [new Mcp(program, [], env, "giver"), new Mcp(program, [], env, "taker")];
    await set({ grants: { [origin]: "read" } });
    const { tabId: moved } = JSON.parse((await giver.call("tabs_create", { url: `${site.url}/log` })).text);
    await until("requests", async () => (await giver.call("read_network", { tabId: moved })).text.includes("/api"));
    await taker.call("tabs_context");
    const pending = giver.raw("computer", { tabId: moved, action: "left_click", coordinate: [100, 100] });
    await until("a prompt", async () => (await prompts())[0]);
    const share = `browser.runtime.sendMessage({ type: "state" }).then(({ sessions }) =>
      browser.runtime.sendMessage({ type: "share", tabId: ${moved}, session: sessions.find((item) => item.client === "taker").id })).then(() => 1)`;
    await inPopup(share);
    await answer("allow", { level: "act" });
    const result = await pending;
    assert.ok(result.failed && result.text.includes("not available"), result.text);
    assert.ok((await giver.raw("read_page", { tabId: moved })).failed);
    const log = (await taker.call("read_network", { tabId: moved })).text;
    assert.ok(!log.includes("/api"), log);
    await taker.call("tabs_close", { tabId: moved });
    await Promise.all([giver.close(), taker.close()]);
    await set({ grants: { [origin]: "act" } });
  });

  await check("a withdrawn permission stops a batch", async () => {
    await open("/form");
    const steps = [
      { name: "find", input: { tabId, query: "full name" } },
      { name: "computer", input: { tabId, action: "wait", duration: 1 } },
      { name: "get_page_text", input: { tabId } },
      { name: "navigate", input: { tabId, url: `${site.url}/second` } },
    ];
    const pending = mcp.raw("batch", { actions: steps });
    await sleep(300);
    await set({ grants: {} });
    await answer("deny");
    const result = await pending;
    assert.ok(result.failed && result.text.includes("1 further steps"), result.text);
    assert.ok(!(await mcp.call("tabs_context")).text.includes("/form"), "the address is hidden again");
    await set({ grants: { [origin]: "act" } });
  });

  await check("a page replaced during a screenshot is not disclosed", async () => {
    await open("/form#race");
    const tab = (await driver.contexts()).find((item) => item.url.endsWith("/form#race"));
    const shots = Array.from({ length: 80 }, () => mcp.raw("computer", { tabId, action: "screenshot" }));
    await shots[1];
    await driver.call("browsingContext.navigate", { context: tab.context, url: `${inner}/second`, wait: "none" });
    await answer("deny");
    const results = await Promise.all(shots);
    assert.ok(results[0].images.length === 1 && results.at(-1).failed);
    const first = results.findIndex((result) => result.failed);
    assert.ok(results.slice(first).every((result) => result.failed && result.images.length === 0));
    await open("/form");
  });

  await check("two sessions with equal identifiers stay apart", async () => {
    const other = new Mcp(program, [], env, "second client");
    const [a, b] = await Promise.all([
      other.call("tabs_create", { url: `${site.url}/second` }),
      mcp.call("tabs_create", { url: `${site.url}/shadow` }),
    ]);
    assert.ok(a.text.includes("/second") && b.text.includes("/shadow"), `${a.text} ${b.text}`);
    assert.ok(!(await other.call("tabs_context")).text.includes("/shadow"));
    await other.close();
  });

  await check("the user ends a session", async () => {
    const other = new Mcp(program, [], env, "to be ended");
    await other.call("tabs_create", { url: `${site.url}/second` });
    await driver.call("browsingContext.reload", { context: user, wait: "complete" });
    await until("the session in the popup", () => inPopup(`document.querySelector("#sessions").innerText.includes("to be ended")`));
    await inPopup(`[...document.querySelectorAll("#sessions li")].find((li) => li.innerText.includes("to be ended")).querySelector("button:last-child").click(); 1`);
    await until("the refusal", async () => (await other.raw("tabs_context")).failed);
    assert.ok((await other.raw("tabs_create", {})).failed);
    await other.close();
  });

  await check("a killed client frees its session", async () => {
    const other = new Mcp(program, [], env, "killed");
    await other.call("tabs_create", {});
    other.child.kill("SIGKILL");
    await until("the session to end", async () => !(await inPopup(`browser.runtime.sendMessage({ type: "state" }).then((s) => JSON.stringify(s))`)).includes("killed"));
  });

  await check("a killed host gives a clear error and recovers", async () => {
    const [file] = await readdir(instances);
    const pid = Number.parseInt(file, 10);
    const pending = mcp.raw("computer", { tabId, action: "screenshot" });
    process.kill(pid);
    const { failed, text } = await pending;
    assert.ok(!failed || /lost|closed|reachable/.test(text), text);
    await sleep(200);
    await inPopup(`browser.runtime.sendMessage({ type: "state" }).then(() => 1)`);
    await until("a new connection", async () => !(await mcp.raw("tabs_context")).failed);
  });

  await check("overhead of one call", async () => {
    const tab = JSON.parse((await mcp.call("tabs_create", { url: `${site.url}/form` })).text).tabId;
    const measure = async (name, args, count) => {
      const times = [];
      for (let i = 0; i < count; i++) {
        const start = performance.now();
        await mcp.call(name, args);
        times.push(performance.now() - start);
      }
      return times.sort((a, b) => a - b)[count >> 1].toFixed(1);
    };
    const report = [
      `tabs_context ${await measure("tabs_context", {}, 40)} ms`,
      `find ${await measure("find", { tabId: tab, query: "name" }, 20)} ms`,
      `read_page ${await measure("read_page", { tabId: tab }, 20)} ms`,
      `screenshot ${await measure("computer", { tabId: tab, action: "screenshot" }, 10)} ms`,
    ];
    console.log(`     median: ${report.join(", ")}`);
  });

  await check("idle processes use little memory, no processor time and no ports", async () => {
    const pids = { server: mcp.child.pid, host: Number.parseInt((await readdir(instances))[0], 10) };
    const usage = () => {
      const script = `Get-Process -Id ${Object.values(pids)} | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64) $($_.TotalProcessorTime.TotalMilliseconds)" }`;
      const output = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
      return Object.fromEntries(output.trim().split(/\r?\n/).map((line) => [line.split(" ")[0], line.replace(",", ".").split(" ").slice(1).map(Number)]));
    };
    // This engine uses a named pipe only, so there is no port to protect.
    const ports = powershell(`Get-NetTCPConnection | Where-Object { $_.OwningProcess -in ${Object.values(pids)} }`);
    assert.deepEqual(ports, []);
    const before = usage();
    await sleep(8000);
    const after = usage();
    for (const [name, pid] of Object.entries(pids)) {
      const [memory, cpu] = [after[pid][0] / 2 ** 20, after[pid][1] - before[pid][1]];
      console.log(`     ${name}: ${memory.toFixed(1)} MB private, ${cpu} ms of processor time in 8 s`);
      assert.ok(memory < 10 && cpu < 20, `${name}: ${memory} MB, ${cpu} ms`);
    }
  });

  await check("turning it off ends the host", async () => {
    await set({ enabled: false });
    await until("the host to end", async () => (await readdir(instances)).length <= 1 && (await mcp.raw("tabs_context")).failed);
    await mcp.close();
  });
}
