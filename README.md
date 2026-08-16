# pi-chatgpt-web

Use your logged-in ChatGPT browser session as a model provider in
[pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), with
optional bridging so ChatGPT can drive pi's native tools.

No API key. Turns go through Chrome via
[opencli](https://opencli.info/docs/adapters/browser/chatgpt.html), so the
conversation is a real ChatGPT thread you can open and read in the browser.

```mermaid
flowchart LR
  You[You in pi] --> Pi[pi agent loop]
  Pi --> Ext[opencli-chatgpt-provider.ts]
  Ext --> Gateway[session gateway<br/>lease + registry]
  Gateway --> OC[opencli chatgpt ask/detail]
  OC --> Chrome[chatgpt.com in Chrome]
```

## Two modes

| Mode | Flag | Tools | Use for |
| --- | --- | --- | --- |
| **B1 chat-only** | default | disabled | Chat-shaped work. Safe, boring, no surprises. |
| **B2 bridge** | `--chatgpt-bridge` | enabled | Agent loops. ChatGPT emits a tool call, pi executes it, the result is injected back into the thread. |

In B2 the browser transcript stays human-readable and pi shows native tool
invocations for the same turns.

**B2 auto-executes every tool call with no confirmation prompt**, including
`bash` and `write`. That is deliberate for a single-operator setup. Do not run
B2 against a repo you are not willing to let a model edit.

## Requirements

| Requirement | Notes |
| --- | --- |
| macOS | Tested here. Linux should work wherever the opencli browser bridge does. |
| Node.js 20+ | pi and opencli are npm packages. |
| Google Chrome | Logged into [chatgpt.com](https://chatgpt.com). |
| pi 0.83+ | `@earendil-works/pi-coding-agent` |
| opencli 1.8.6 | Pinned. The overlays are hash-gated to this exact version. |

## Install

```bash
npm install -g @earendil-works/pi-coding-agent
npm install -g @jackwener/opencli@1.8.6

git clone https://github.com/tzachbon/pi-chatgpt-web.git
cd pi-chatgpt-web
cp -R extensions/* ~/.pi/agent/extensions/
node overlays/apply-overlay.mjs
```

Then confirm the bridge is alive:

```bash
opencli doctor
opencli chatgpt status -f json     # expect Login: Yes
```

Start pi and pick `chatgpt-web/default` in `/model`, or:

```bash
pi --provider chatgpt-web                    # B1 chat-only
pi --provider chatgpt-web --chatgpt-bridge   # B2 tools enabled
```

Re-run `node overlays/apply-overlay.mjs` after any `npm install -g
@jackwener/opencli` - npm overwrites the patched files. See
[`overlays/README.md`](overlays/README.md) for what the patches change and how
to revert them.

## Wire format

In B2, the model calls a tool by starting a reply with a bare `tool` line
followed by one JSON object:

```
tool
{"name": "read", "arguments": {"path": "/tmp/notes.txt"}}
```

A fenced ` ```tool ` block is accepted too, but ChatGPT strips fences often
enough that the bare form is what the injected brief teaches. One tool call per
reply. The result comes back on the thread as a `[Tool result: <name>]` user
message, which is why the browser transcript stays readable.

The startup brief - environment, tool catalog, call format, result loop - is
injected on the first turn of a session. You do not write it yourself.

## Session gateway

`extensions/chatgpt-gateway/` keeps concurrent pi sessions from fighting over
the same Chrome tab.

* **Registry** (`~/.pi/agent/chatgpt-gateway/registry.json`) tracks active
  sessions, their pids, and their ChatGPT `conversationId`.
* **Lease** serializes turns. A second session that tries to take the bridge
  mid-turn gets `gateway_busy` with the current owner rather than a corrupted
  thread.
* **Reaping** drops entries whose process is gone or whose last activity is
  older than the TTL, so a crashed session does not wedge the gateway.

Named browser sessions (`--browser-session`, added by the overlay) give each
pi session its own persistent tab.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `OPENCLI_CHATGPT_DEBUG` | unset | `1` logs every opencli invocation, poll, and gateway transition. |
| `PI_CHATGPT_BRIDGE` | unset | `1` forces B2 without the flag. |
| `OPENCLI_CHATGPT_MODEL` | unset | Model slug passed through to the ChatGPT UI. |
| `CHATGPT_GATEWAY_CAP` | `1` | Concurrent gateway holders. Raise only if you know your bridge tolerates it. |
| `CHATGPT_GATEWAY_LEASE_TTL_SEC` | `120` | Seconds of inactivity before a lease is reaped. |
| `OPENCLI_ROOT` | global npm root | Where `apply-overlay.mjs` looks for opencli. |

## Known limits

* **Latency.** Turns are delivered by polling `opencli chatgpt detail`, not by
  token streaming. You get incremental text per turn, not per token.
* **DOM fragility.** The read path prefers ChatGPT's authenticated messages
  endpoint and falls back to scraping. Both can break when ChatGPT ships UI
  changes. That is the cost of not using the API.
* **One tool call per reply.** Parallel tool calls are not supported.
* **No token accounting.** Cost and token counts report zero; the browser
  session does not expose them.
* **Version pin.** The overlays are md5-gated to opencli 1.8.6 and refuse to
  apply to anything else.

## Development

Rather than copying into `~/.pi/agent/extensions/` and copying back to commit,
symlink the checkout so edits land straight in the working tree:

```bash
cd ~/.pi/agent/extensions
mv opencli-chatgpt-provider.ts opencli-chatgpt-provider.ts.bak
mv chatgpt-gateway chatgpt-gateway.bak
ln -s /path/to/pi-chatgpt-web/extensions/opencli-chatgpt-provider.ts .
ln -s /path/to/pi-chatgpt-web/extensions/chatgpt-gateway .
```

pi resolves the symlinks and the relative `./chatgpt-gateway/*` imports work
unchanged. Confirm the provider still registers:

```bash
pi --list-models | grep chatgpt-web    # expect: chatgpt-web  default  128K  8.2K
```

Editors that save by writing a temp file and renaming will replace the symlink
with a regular file. If commits stop showing your edits, check
`ls -l ~/.pi/agent/extensions` for a link that turned into a file.

## Traycer

The provider recognizes Traycer A2A agent-message envelopes and will route
replies through `traycer_send_message` when a reply is expected. This is
optional. Nothing breaks if you never use Traycer.

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) - the files under
`overlays/patches/` are modifications to Apache-2.0 code from
[opencli](https://github.com/jackwener/opencli), applied locally to your own
install rather than redistributed here.
