# Notes for the AMO reviewer

Remote Lisek lets an AI assistant which runs on the computer of the user (an MCP client) operate tabs that the user has allowed. It needs the companion program from this repository, connected through native messaging.

The extension is plain JavaScript without a build step, minification or third-party libraries.

## Permissions

| Permission | Reason |
|---|---|
| `nativeMessaging` | The only channel to the companion program. |
| `<all_urls>` | `tabs.captureTab` requires it, and the user chooses the sites at run time. Each site still needs explicit consent in the extension. |
| `scripting` | Injects the bundled `page.js` and `console.js`. No code is received from outside. `console.js` is registered only during a load and not while the user has the same host open. |
| `tabs`, `tabGroups` | Opens, lists and marks the tabs of the assistant. |
| `webNavigation` | Detects the end of a page load and a change of the document. |
| `webRequest` | Lists requests of the assistant's tabs for debugging. Listeners are limited to these tabs and never block. |
| `storage` | Settings and remembered consents. |

## Remote code

There is none. `background/tools.js` contains the closed list of operations. Messages carry only data such as coordinates, texts and element references. `scripting.executeScript` is always called with bundled files or with functions defined in the source.

## Consent

The extension is off after installation. The user turns it on, accepts each connection, and accepts each site separately for reading and for acting. See `docs/privacy.md` and `docs/threat-model.md`.

## How to test

1. Download the program for Windows from the releases of this repository and run `remote-lisek.exe install`, or build it: `cargo build --release`, then `target/release/remote-lisek install`.
2. Install the extension, click its button and turn on connections.
3. Connect any MCP client to `remote-lisek mcp`, or run `npx @modelcontextprotocol/inspector remote-lisek mcp`.
4. Call `tabs_create` with `{"url": "https://example.com"}`, accept both questions, then call `read_page`.
