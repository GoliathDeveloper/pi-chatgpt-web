# opencli overlays

Local patches against `@jackwener/opencli@1.8.6`. They are needed for the
gateway's session isolation; the provider works without them in single-session
chat mode, but concurrent pi sessions will fight over the same Chrome tab.

## Usage

```bash
node overlays/apply-overlay.mjs            # apply
node overlays/apply-overlay.mjs --verify   # report state, change nothing
node overlays/apply-overlay.mjs --revert   # restore pristine upstream files
```

Set `OPENCLI_ROOT` to patch a non-global install. Re-run `apply` after every
`npm install -g @jackwener/opencli` - npm overwrites the patched files.

## Safety

Each target is md5-gated on both sides. A file must hash as pristine 1.8.6
before it is patched, and must hash to the recorded patched md5 afterwards or
the original is restored. A file in any other state aborts the run rather than
being patched blind, so a version bump or a hand-edit fails loudly instead of
producing a half-patched install.

`apply` and `revert` are both idempotent.

## What each patch does

| Target | Change |
| --- | --- |
| `dist/src/cli-argv-preprocess.js` | Registers `--browser-session` as a value-taking option so argv preprocessing does not swallow its argument. |
| `dist/src/commanderAdapter.js` | Declares `--browser-session <name>` on browser subcommands and threads it into the adapter options record. |
| `dist/src/execution.js` | Derives the tab lease key `site:<site>:<name>` from `--browser-session`, forces `persistent` + `keep-tab` for named sessions, and adds session debug logging behind `OPENCLI_CHATGPT_DEBUG=1`. |
| `clis/chatgpt/utils.js` | The large one. Reads a conversation through ChatGPT's authenticated messages endpoint first, falling back to the existing DOM scrape when that fails. Also adds scroll and quiescence preparation before scraping. Cheap repeated reads are what make per-turn polling viable. |

## Upstream

These are modifications to Apache-2.0 licensed code. See `../NOTICE`. Nothing
upstream is redistributed here - the patches apply to a copy you installed
yourself.

If upstream lands equivalent support, drop the overlay: run `--revert`, delete
this directory, and unpin the opencli version in the top-level README.
