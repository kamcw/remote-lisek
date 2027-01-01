/** Behaviour which both engines have to share. */
import assert from "node:assert/strict";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { jpegSize, until } from "./lib.mjs";

const refOf = (text, label) => {
  const line = text.split("\n").find((item) => item.includes(label) && item.includes("[ref_"));
  assert.ok(line, `no "${label}" in:\n${text}`);
  return /\[(ref_\d+(?:@\d+)?)\]/.exec(line)[1];
};

export async function shared({ mcp, site, home, engine, check }) {
  const created = await mcp.call("tabs_create", { url: `${site.url}/form` });
  const { tabId } = JSON.parse(created.text);
  const open = (page) => mcp.call("navigate", { tabId, url: `${site.url}${page}` });
  const read = async (args = {}) => (await mcp.call("read_page", { tabId, ...args })).text;
  const click = (args) => mcp.call("computer", { tabId, action: "left_click", ...args });
  const find = async (query, label = query) => refOf((await mcp.call("find", { tabId, query })).text, label);

  await check("read_page shows structure and hides secrets", async () => {
    const text = await read();
    for (const part of ['heading "Order"', 'textbox "Full name"', "value=[hidden]", 'options="Red | Green"', 'button "Send order"']) {
      assert.ok(text.includes(part), `${part}\n${text}`);
    }
    assert.ok(!text.includes("hunter2") && !text.includes("invisible text"), text);
    assert.ok(!(await read({ filter: "interactive" })).includes("heading"));
    await open("/long");
    const [short, long] = [await read({ maxChars: 500 }), await read()];
    assert.ok(short.length < 700 && long.length > 5000, `${short.length} of ${long.length}`);
    await open("/form");
    assert.ok((await mcp.raw("read_page", { tabId, maxChars: 10 })).failed, "limits are enforced");
  });

  await check("type, key and submit", async () => {
    await click({ ref: await find("full name", "Full name") });
    const typed = await mcp.call("computer", { tabId, action: "type", text: "Zażółć gęślą" });
    assert.ok(typed.text.includes("Zażółć gęślą"), typed.text);
    await mcp.call("computer", { tabId, action: "key", text: "Backspace", repeat: 3 });
    await mcp.call("computer", { tabId, action: "key", text: "Enter" });
    assert.ok((await read()).includes("submit Zażółć gę"), await read());
    await mcp.call("computer", { tabId, action: "key", text: "ctrl+a Delete" });
    await mcp.call("computer", { tabId, action: "type", text: "x" });
    assert.ok((await read()).includes('textbox "Full name" ') && (await read()).includes('value="x"'));
  });

  await check("form_input", async () => {
    const text = await read();
    await mcp.call("form_input", { tabId, ref: refOf(text, "Accept terms"), value: true });
    await mcp.call("form_input", { tabId, ref: refOf(text, "Colour"), value: "green" });
    await mcp.call("form_input", { tabId, ref: refOf(text, "Day"), value: "2030-01-31" });
    await mcp.call("form_input", { tabId, ref: refOf(text, '"Notes"'), value: "two\nlines" });
    const after = await read();
    for (const part of ["terms true", 'value="Green"', 'value="2030-01-31"', 'value="two lines"']) assert.ok(after.includes(part), after);
    const wrong = await mcp.raw("form_input", { tabId, ref: refOf(text, "Colour"), value: "blue" });
    assert.ok(wrong.failed && wrong.text.includes("Red | Green"), wrong.text);
    assert.ok((await mcp.raw("computer", { tabId, action: "left_click", ref: refOf(text, "Colour") })).failed);
  });

  await check("typing into contenteditable", async () => {
    await click({ ref: refOf(await read(), '"Editor"') });
    await mcp.call("computer", { tabId, action: "key", text: "ctrl+End" });
    await mcp.call("computer", { tabId, action: "type", text: " more" });
    assert.match(await read(), /start more|more start/);
  });

  await check("file_upload respects allowed folders", async () => {
    const ref = refOf(await read(), "Photo");
    const dir = path.join(home, "shared");
    const file = path.join(dir, "photo.txt");
    await mkdir(dir, { recursive: true });
    await writeFile(file, "abcde".repeat(300_000));
    assert.ok((await mcp.raw("file_upload", { tabId, ref, paths: [file] })).failed);
    await writeFile(path.join(home, "config.json"), JSON.stringify({ upload_roots: [dir] }));
    await mcp.call("file_upload", { tabId, ref, paths: [file] });
    await until("upload", async () => (await read()).includes("file photo.txt 1500000 abcde"));
    assert.ok((await mcp.raw("file_upload", { tabId, ref, paths: [path.join(home, "config.json")] })).failed);
    const second = path.join(dir, "second.txt");
    await writeFile(second, "vwxyz");
    assert.ok((await mcp.raw("file_upload", { tabId: 999_999, ref, paths: [file] })).failed);
    await mcp.call("file_upload", { tabId, ref, paths: [second] });
    await until("the second file", async () => (await read()).includes("file second.txt 5 vwxyz"));
  });

  await check("trust of clicks", async () => {
    await click({ ref: await find("send order", "Send order") });
    const { text } = await mcp.call("tabs_context");
    assert.ok(text.includes(`trusted ${engine === "bidi"}`), text);
  });

  await check("navigation by link, back, and new tabs", async () => {
    await open("/links");
    const text = await read();
    const second = await click({ ref: refOf(text, "Second page") });
    assert.ok(second.text.includes("/second"), second.text);
    assert.ok((await mcp.raw("computer", { tabId, action: "left_click", ref: refOf(text, "Second page") })).failed, "stale ref");
    assert.ok((await mcp.call("navigate", { tabId, url: "back" })).text.includes("/links"));
    const again = await read();
    const opened = await click({ ref: refOf(again, "New window link") });
    const id = Number(/new tab was opened: (\d+)/.exec(opened.text)?.[1]);
    assert.ok(id, opened.text);
    await until("new tab", async () => (await mcp.raw("get_page_text", { tabId: id })).text.includes("Body text of the article."));
    await mcp.call("tabs_close", { tabId: id });
    assert.ok((await mcp.raw("read_page", { tabId: id })).failed);
  });

  await check("references do not survive their page or reach another tab", async () => {
    await open("/form");
    const old = refOf(await read(), "Full name");
    await open("/links");
    const text = await read();
    assert.ok((await mcp.raw("computer", { tabId, action: "left_click", ref: old })).failed);
    assert.equal(await read(), text);
    await open("/frames");
    const inner = refOf(await read(), "Inner button");
    const { tabId: other } = JSON.parse((await mcp.call("tabs_create", { url: `${site.url}/second` })).text);
    assert.ok((await mcp.raw("computer", { tabId: other, action: "left_click", ref: inner })).failed);
    assert.ok(!(await read()).includes("inner clicked"));
    await mcp.call("tabs_close", { tabId: other });
  });

  await check("a covered element is not clicked", async () => {
    await open("/covered");
    const text = await read();
    const refused = await mcp.raw("computer", { tabId, action: "left_click", ref: refOf(text, '"Under"') });
    assert.ok(refused.failed && refused.text.includes("covered by"), refused.text);
    assert.ok(!(await mcp.call("tabs_context")).text.includes("was clicked"));
    await click({ ref: refOf(text, "checkbox") });
    assert.match(await read(), /checkbox .*checked/);
  });

  await check("screenshots hide codes", async () => {
    const shot = async (code) => {
      await open(`/second`);
      await open(`/code#${code}`);
      return (await mcp.call("computer", { tabId, action: "screenshot" })).images[0].data;
    };
    const [first, second, longer] = [await shot("111111"), await shot("987654"), await shot("1")];
    assert.ok(first === second, "the code is visible");
    assert.ok(first !== longer, "the field is visible");
  });

  await check("shadow DOM", async () => {
    await open("/shadow");
    await click({ ref: await find("inside shadow", "Inside shadow") });
    assert.ok((await read()).includes("shadow clicked"));
  });

  await check("embedded frames", async () => {
    await open("/frames");
    const text = await read();
    await click({ ref: refOf(text, "Inner button") });
    assert.ok((await read()).includes("inner clicked"), await read());
    await click({ ref: refOf(text, "Inner field") });
    await mcp.call("computer", { tabId, action: "type", text: "deep" });
    assert.ok((await read()).includes('value="deep"'), await read());
  });

  await check("screenshot, coordinates and zoom", async () => {
    await open("/frames");
    const shot = await mcp.call("computer", { tabId, action: "screenshot" });
    const [, width, height] = /of (\d+)x(\d+)/.exec(shot.text).map(Number);
    const size = jpegSize(shot.images[0].data);
    assert.ok(Math.abs(size[0] - width) <= 20 && Math.abs(size[1] - height) <= 20, `${size} ${width}x${height}`);
    // The frame starts below the heading; its button covers the upper left part.
    await click({ coordinate: [100, 110] });
    assert.ok((await read()).includes("inner clicked"), await read());
    const zoomed = jpegSize((await mcp.call("computer", { tabId, action: "zoom", region: [0, 0, 300, 200] })).images[0].data);
    assert.ok(zoomed[0] > 900, String(zoomed));
  });

  await check("scrolling", async () => {
    await open("/scroll");
    const down = await mcp.call("computer", { tabId, action: "scroll", scrollDirection: "down", scrollAmount: 5 });
    assert.match(down.text, /500/);
    await click({ ref: await find("bottom button", "Bottom button") });
  });

  await check("drag and drop", async () => {
    await open("/drag");
    await mcp.call("computer", { tabId, action: "left_click_drag", startCoordinate: [40, 40], coordinate: [240, 40] });
    assert.ok((await mcp.call("get_page_text", { tabId })).text.includes("payload"));
  });

  await check("console and network", async () => {
    await open("/log");
    const log = await until("console", async () => {
      const { text } = await mcp.call("read_console", { tabId });
      return text.includes("late failure") && text;
    });
    assert.ok(log.includes("hello") && log.includes("[error] bad thing"), log);
    assert.ok(!(await mcp.call("read_console", { tabId, onlyErrors: true, clear: true })).text.includes("hello"));
    const network = await until("network", async () => {
      const { text } = await mcp.call("read_network", { tabId, urlPattern: "/api" });
      return text.includes("/api") && text;
    });
    assert.ok(network.includes("token=…") && !network.includes("abc123"), network);
  });

  await check("batch stops at the first error", async () => {
    const result = await mcp.raw("batch", {
      actions: [
        { name: "navigate", input: { tabId, url: `${site.url}/form` } },
        { name: "computer", input: { tabId, action: "left_click", ref: "ref_9999" } },
        { name: "navigate", input: { tabId, url: `${site.url}/second` } },
      ],
    });
    assert.ok(result.failed && result.text.includes("1 further steps"), result.text);
    assert.ok((await mcp.call("tabs_context")).text.includes("/form"));
  });

  await check("bad input is refused", async () => {
    for (const [name, args] of [
      ["navigate", { tabId, url: "file:///C:/Windows/win.ini" }],
      ["navigate", { tabId, url: "javascript:alert(1)" }],
      ["navigate", { tabId, url: "about:config" }],
      ["read_page", { tabId: 999_999 }],
      ["computer", { tabId, action: "left_click" }],
      ["computer", { tabId, action: "key", text: "hyper+a" }],
      ["nonsense", {}],
    ]) {
      assert.ok((await mcp.raw(name, args)).failed, name);
    }
    assert.ok((await mcp.raw("navigate", { tabId, url: "http://127.0.0.1:9/" })).failed, "closed port");
  });

  await check("resize_window", async () => {
    const { tabId: own } = JSON.parse((await mcp.call("tabs_create", { url: `${site.url}/second`, newWindow: true })).text);
    await mcp.call("resize_window", { tabId: own, width: 700, height: 600 });
    const { text } = await mcp.call("computer", { tabId: own, action: "screenshot" });
    assert.ok(Number(/of (\d+)x/.exec(text)[1]) <= 700, text);
    await mcp.call("tabs_close", { tabId: own });
  });

  return { tabId, open, read, click, find };
}
