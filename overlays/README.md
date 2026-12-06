# opencli overlays

**LEGACY — opencli 1.8.6 only.** The pinned opencli (2.0.3) ships native session
support (`--site-session`, `--keep-tab`) and does **not** need these patches.
`apply-overlay.mjs` will abort against 2.0.3 by design (md5 gate). Kept for
reference/revert workflows on 1.8.6 installs.

Local patches against `@jackwener/opencli@1.8.6`. They add the named-tab support
the session gateway depends on. Without them the provider handles single-session
chat, but two pi sessions will contend for one Chrome tab.

## Usage

```bash
node overlays/apply-overlay.mjs            # apply
node overlays/apply-overlay.mjs --verify   # report state, change nothing
node overlays/apply-overlay.mjs --revert   # restore pristine upstream files
```

Set `OPENCLI_ROOT` to patch a non-global install. Re-run `apply` after every
`npm install -g @jackwener/opencli`, since npm overwrites the patched files.

## Safety

The script md5-gates each target on both sides. A file has to hash as pristine
1.8.6 before the script patches it, and has to hash to the recorded patched md5
afterwards or the script restores the original. Any other hash aborts the run,
so a version bump or a hand-edit fails instead of producing a half-patched
install.

`apply` and `revert` are both idempotent.

## What each patch does

| Target | Change |
| --- | --- |
| `dist/src/cli-argv-preprocess.js` | Registers `--browser-session` as a value-taking option, so argv preprocessing keeps its argument. |
| `dist/src/commanderAdapter.js` | Declares `--browser-session <name>` on browser subcommands and threads it into the adapter options record. |
| `dist/src/execution.js` | Derives the tab lease key `site:<site>:<name>` from `--browser-session`, forces `persistent` plus `keep-tab` for named sessions, and logs session state behind `OPENCLI_CHATGPT_DEBUG=1`. |
| `clis/chatgpt/utils.js` | The largest patch. Reads a conversation through ChatGPT's authenticated messages endpoint, falls back to the existing DOM scrape, and prepares the page with scroll and quiescence checks before scraping. Per-turn polling depends on those reads staying cheap. |

## Upstream

These patches modify Apache-2.0 licensed code; see `../NOTICE`. They apply to
the copy of opencli you installed, and this repo redistributes no upstream
source.

If upstream lands equivalent support, run `--revert`, delete this directory, and
unpin the opencli version in the top-level README.
