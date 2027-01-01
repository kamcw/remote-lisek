/** Helpers of the end-to-end tests. They use nothing but Node itself. */
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const FIREFOX = process.env.REMOTE_LISEK_FIREFOX ?? "C:/Program Files/Mozilla Firefox/firefox.exe";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Repeats a check until it returns something, or fails after the given time. */
export async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

/** Runs a PowerShell expression and returns the lines of its output. */
export function powershell(script, env = {}) {
  const options = { encoding: "utf8", env: { ...process.env, ...env } };
  return execFileSync("pwsh", ["-NoProfile", "-Command", script], options).split(/\r?\n/).filter(Boolean);
}

// --------------------------------------------------------------------- pages

const PAGES = {
  "/form": `<title>Form</title><h1>Order</h1>
    <form id=f onsubmit="event.preventDefault();log('submit '+new FormData(f).get('name'))">
      <label>Full name <input name=name></label>
      <label>Secret <input name=pw type=password value=hunter2></label>
      <label><input type=checkbox name=terms> Accept terms</label>
      <label>Colour <select name=colour><option value=r>Red<option value=g>Green</select></label>
      <label>Day <input type=date name=day></label>
      <label>Photo <input type=file name=photo></label>
      <textarea aria-label=Notes></textarea>
      <button>Send order</button>
    </form>
    <div id=ed contenteditable aria-label=Editor><p>start</p></div>
    <p hidden>invisible text</p><p id=log></p>
    <script>const log=(t)=>{document.querySelector('#log').textContent+=t+';'};
      document.querySelector('[name=photo]').onchange=async(e)=>{const x=e.target.files[0];log('file '+x.name+' '+x.size+' '+(await x.text()).slice(0,5))};
      document.querySelector('[name=terms]').onchange=(e)=>log('terms '+e.target.checked);
      document.querySelector('button').addEventListener('click',(e)=>{document.title='trusted '+e.isTrusted});
    </script>`,
  "/links": `<title>Links</title><a href=/second>Second page</a><br><a href=/second target=_blank>New window link</a><br>
    <a href=#part>Fragment</a><p id=part>part</p>`,
  "/second": `<title>Second</title><main><h1>Second page</h1><p>Body text of the article.</p></main>`,
  "/shadow": `<title>Shadow</title><div id=host></div><script>
      const r=document.querySelector('#host').attachShadow({mode:'open'});
      r.innerHTML='<button>Inside shadow</button><p></p>';
      r.querySelector('button').onclick=()=>{r.querySelector('p').textContent='shadow clicked'};</script>`,
  "/frames": `<title>Frames</title><h1>Outer</h1><iframe src="http://localhost:PORT/inner" width=400 height=200 style="border:5px solid;padding:7px"></iframe>`,
  "/inner": `<body style="margin:0"><button style="width:200px;height:60px" onclick="this.textContent='inner clicked'">Inner button</button>
    <input aria-label="Inner field" style="display:block;width:200px;height:40px">`,
  "/log": `<title>Log</title><script>console.log('hello',{a:1});console.error('bad thing');fetch('/api?token=abc123');setTimeout(()=>{throw new Error('late failure')})</script>`,
  "/scroll": `<title>Scroll</title><div style="height:5000px">tall</div><button>Bottom button</button>`,
  "/long": `<title>Long</title>${"<p>A paragraph of some length.</p>".repeat(200)}`,
  "/code": `<title>Code</title><input name=otp-code style="font:40px monospace"><script>document.querySelector('input').value=location.hash.slice(1)</script>`,
  "/covered": `<title>Covered</title><style>div{position:fixed;inset:0;background:#0008}</style>
    <button onclick="document.title='was clicked'">Under</button><div>Accept cookies</div>
    <label style="position:relative;z-index:1"><input type=checkbox style="opacity:0"><b style="position:absolute;inset:0">Custom</b></label>`,
  "/tinted": `<title>Tinted</title><iframe src="http://localhost:PORT/tint" width=400 height=200></iframe>`,
  "/tint": `<script>document.documentElement.style.background='hsl('+Math.random()*360+' 90% 50%)'</script>`,
  "/drag": `<title>Drag</title><style>body{margin:0}div{position:absolute;width:80px;height:80px}</style>
    <div id=a draggable=true style="left:0;top:0;background:red">A</div><div id=b style="left:200px;top:0;background:blue">B</div>
    <script>a.ondragstart=e=>e.dataTransfer.setData('text','payload');b.ondragover=e=>e.preventDefault();b.ondrop=e=>{e.preventDefault();b.textContent=e.dataTransfer.getData('text')}</script>`,
  "/dialog": `<title>Dialog</title><button onclick="document.title='answer '+confirm('Sure?')">Ask</button>`,
};

export async function serve() {
  const server = http.createServer((request, response) => {
    const body = PAGES[request.url.split("?")[0]];
    response.setHeader("content-type", "text/html; charset=utf-8");
    // A strict policy must not stop the page agent.
    response.setHeader("content-security-policy", "script-src 'unsafe-inline'; object-src 'none'");
    response.end(body ? `<!doctype html>${body.replace("PORT", server.address().port)}` : "{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, close: () => server.close() };
}

// ----------------------------------------------------------------------- MCP

/** Minimal MCP client which talks to the program like an assistant does. */
export class Mcp {
  constructor(program, args, env, name = "e2e") {
    this.child = spawn(program, ["mcp", ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    this.exited = new Promise((resolve) => this.child.once("exit", resolve));
    this.waiting = new Map();
    this.next = 0;
    let buffer = "";
    this.child.stdout.setEncoding("utf8").on("data", (data) => {
      const lines = (buffer + data).split("\n");
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line);
        this.waiting.get(message.id)?.(message);
        this.waiting.delete(message.id);
      }
    });
    this.ready = this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1" },
    }).then((answer) => {
      this.send({ method: "notifications/initialized" });
      return answer;
    });
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  request(method, params) {
    const id = ++this.next;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  /** Calls a tool and returns its text, images and error flag. */
  async raw(name, args = {}) {
    await this.ready;
    const { result, error } = await this.request("tools/call", { name, arguments: args });
    if (error) throw new Error(`${name}: ${JSON.stringify(error)}`);
    const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    return { text, images: result.content.filter((item) => item.type === "image"), failed: result.isError === true };
  }

  /** Starts a call which the client gives up. */
  abandon(name, args) {
    this.request("tools/call", { name, arguments: args });
    const requestId = this.next;
    return () => this.send({ method: "notifications/cancelled", params: { requestId } });
  }

  async call(name, args) {
    const result = await this.raw(name, args);
    if (result.failed) throw new Error(`${name} ${JSON.stringify(args)}: ${result.text}`);
    return result;
  }

  async close() {
    this.child.stdin.end();
    await this.exited;
  }
}

// ---------------------------------------------------------------------- BiDi

/** Firefox with a remote interface, used to play the part of the user. */
export class Driver {
  static async start(profile, env) {
    const driver = new Driver();
    driver.child = spawn(FIREFOX, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port=0"], {
      // Lets the test operate the pages of the extension. Only for this temporary profile.
      env: { ...process.env, ...env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    driver.exited = new Promise((resolve) => driver.child.once("exit", resolve));
    const url = await new Promise((resolve) => {
      let text = "";
      driver.child.stderr.on("data", (data) => {
        text = (text + data).slice(-4000);
        const match = /BiDi listening on (ws:\S+)/.exec(text);
        if (match) resolve(match[1]);
      });
    });
    driver.socket = new WebSocket(`${url}/session`);
    driver.waiting = new Map();
    driver.next = 0;
    await new Promise((resolve, reject) => {
      driver.socket.onopen = resolve;
      driver.socket.onerror = reject;
    });
    driver.socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      driver.waiting.get(message.id)?.(message);
      driver.waiting.delete(message.id);
    };
    await driver.call("session.new", { capabilities: {} });
    return driver;
  }

  async call(method, params = {}) {
    const id = ++this.next;
    const answer = await new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    if (answer.type === "error") throw new Error(`${method}: ${answer.error} ${answer.message}`);
    return answer.result;
  }

  async evaluate(context, expression) {
    const answer = await this.call("script.evaluate", { expression, target: { context }, awaitPromise: true });
    if (answer.type === "exception") throw new Error(answer.exceptionDetails.text);
    return answer.result.value;
  }

  async contexts() {
    return (await this.call("browsingContext.getTree", { maxDepth: 0 })).contexts;
  }

  async close() {
    this.call("browser.close").catch(() => {});
    await Promise.race([this.exited, sleep(5000)]);
    this.child.kill();
  }
}

/** Width and height from the header of a JPEG picture. */
export function jpegSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  for (let at = 2; at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
    if (bytes[at + 1] >= 0xc0 && bytes[at + 1] <= 0xc2) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
  }
  throw new Error("not a JPEG picture");
}
