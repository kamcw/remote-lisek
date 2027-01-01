import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { FIREFOX, Mcp, powershell, until } from "./lib.mjs";
import { shared } from "./suite.mjs";

/** Counts processes whose command line mentions the directory of the test. */
function processes(home) {
  const script = `@(Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine -like "*$env:LISEK_HOME*" }).Count`;
  return Number(powershell(script, { LISEK_HOME: home })[0]);
}

/** Opens a WebSocket by hand, as a page or a rebound host name would, and returns the status. */
function handshake(port, headers) {
  const upgrade = { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" };
  return new Promise((resolve, reject) => {
    const request = http.get({ agent: false, host: "127.0.0.1", port, path: "/session", headers: { ...upgrade, ...headers } });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.on("response", (response) => resolve(response.resume().statusCode));
    request.on("error", reject);
    request.setTimeout(5000, () => request.destroy(new Error(`no answer to ${JSON.stringify(headers)}`)));
  });
}

export default async function test({ program, home, site, engine, check }) {
  const env = { REMOTE_LISEK_HOME: home };
  const args = ["--engine", "bidi", "--headless", "--firefox", FIREFOX];
  const mcp = new Mcp(program, args, env);
  await mcp.call("tabs_context");
  // Starts while the first browser is being tested, which shortens the run.
  const other = new Mcp(program, args, env, "other");
  const neighbour = other.call("tabs_context");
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

  await check("the remote interface is closed to others", async () => {
    const { ws_port: port } = JSON.parse(await readFile(path.join(home, "bidi/profile-1/WebDriverBiDiServer.json"), "utf8"));
    const addresses = powershell(`Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object LocalAddress`);
    assert.deepEqual(addresses, ["127.0.0.1"]);
    assert.equal(await handshake(port, { Origin: "https://attacker.example" }), 400);
    assert.equal(await handshake(port, { Host: "attacker.example" }), 400);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/session`);
    await new Promise((resolve, reject) => Object.assign(socket, { onopen: resolve, onerror: () => reject(new Error("no connection")) }));
    const answer = new Promise((resolve) => (socket.onmessage = ({ data }) => resolve(JSON.parse(data))));
    socket.send(JSON.stringify({ id: 1, method: "session.new", params: { capabilities: {} } }));
    assert.equal((await answer).error, "session not created");
    socket.close();
  });

  await check("other accounts have no access to the data", async () => {
    const script = `$acl = Get-Acl -LiteralPath $env:LISEK_HOME; $acl.AreAccessRulesProtected
      $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }
      [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`;
    const [isProtected, ...accounts] = powershell(script, { LISEK_HOME: home });
    assert.equal(isProtected, "True");
    const user = accounts.pop();
    assert.deepEqual(accounts.sort(), ["S-1-5-18", "S-1-5-32-544", user].sort());
  });

  await check("two servers use separate browsers", async () => {
    await neighbour;
    const { text } = await other.call("tabs_context");
    assert.ok(!text.includes(site.url), text);
    await other.close();
    assert.ok(!existsSync(path.join(home, "bidi/profile-2")), "the profile is deleted");
  });

  await check("no browser survives a killed server", async () => {
    assert.ok(processes(home) > 0);
    mcp.child.kill("SIGKILL");
    await mcp.exited;
    await until("firefox to end", () => processes(home) === 0, 20_000);
  });
}
