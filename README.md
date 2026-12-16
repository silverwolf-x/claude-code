# @cometix/claude-code

[![Anthropic Claude Code](https://badgen.net/npm/v/@anthropic-ai/claude-code?style=flat&label=Anthropic%20Claude%20Code&color=D97757&icon=anthropic)](https://www.npmjs.com/package/@anthropic-ai/claude-code)[![released](https://img.shields.io/github/release-date/anthropics/claude-code?display_date=published_at&style=flat-square&label=&color=EBB09B)](https://www.npmjs.com/package/@anthropic-ai/claude-code)
[![this build](https://badgen.net/github/release/silverwolf-x/claude-code?style=flat&label=this%20build&color=2ea44f&icon=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgLTEgMTkgMTIiPjxwYXRoIGZpbGw9IiNkNzc3NTciIGQ9Ik0zIDBoMTN2MUgzek0zIDFoMTN2MUgzek0zIDJoM3YxSDN6TTcgMmg3djFIN3pNMTUgMmgxdjFIMTV6TTMgM2gzdjFIM3pNNyAzaDd2MUg3ek0xNSAzaDF2MUgxNXpNMSA0aDE3djFIMXpNMSA1aDE3djFIMXpNMyA2aDEzdjFIM3pNMyA3aDEzdjFIM3pNMyA4aDF2MUgzek01IDhoMXYxSDV6TTEzIDhoMXYxSDEzek0xNSA4aDF2MUgxNXpNMyA5aDF2MUgzek01IDloMXYxSDV6TTEzIDloMXYxSDEzek0xNSA5aDF2MUgxNXoiLz48cGF0aCBmaWxsPSIjMTQxNDE0IiBkPSJNNiAyaDF2MUg2ek0xNCAyaDF2MUgxNHpNNiAzaDF2MUg2ek0xNCAzaDF2MUgxNHoiLz48L3N2Zz4=&iconWidth=21)](https://github.com/silverwolf-x/claude-code/releases/latest)[![released](https://img.shields.io/github/release-date/silverwolf-x/claude-code?display_date=published_at&style=flat-square&label=&color=94D3A6)](https://github.com/silverwolf-x/claude-code/releases/latest)

Claude Code restored for Node.js — extracted from the official Bun SEA binaries and patched to run on the Node.js runtime.

Since v2.1.113 Anthropic ships Claude Code as native Bun binaries rather than Node-runnable JavaScript. This project unpacks builds that still embed JavaScript and reassembles a standard npm package.

On Windows x64, 2.1.337 is the last verified Node build here. Starting with 2.1.339, the tested Windows packages contain AOT code instead of a JS entry point. The separate [experimental AOT patcher](docs/windows-x64-aot.md) currently has six verified native patch adapters and one companion mod. It does not recover a runnable `cli.js` or support every legacy patch. It defaults to a dry run. Modified EXE copies lose their valid Authenticode signature, and the experimental path is not wired into release CI.

## Install

```bash
pnpm add -g https://github.com/silverwolf-x/claude-code/releases/latest/download/cometix-claude-code-win32-x64.tgz
```

Installs the latest Windows x64 build from this fork's releases. npm installs the same tarball:

```bash
npm install -g --allow-remote=all https://github.com/silverwolf-x/claude-code/releases/latest/download/cometix-claude-code-win32-x64.tgz
```

`--allow-remote=all` lifts npm's default refusal to install from a URL, for this one command only.

Requires **Node.js 24 or newer**. The bundle uses `using` / `await using` (explicit resource management), which earlier releases reject at parse time, and reads zstd-framed assets through `node:zlib`.

## How it works

1. Download the official binaries for all 8 targets (darwin/linux/win32 × arm64/x64, plus the two musl variants)
2. Extract the embedded modules and native libraries from the Bun SEA container
3. Rewrite the code for Node: virtual-filesystem paths, Bun-only globals, module loading
4. Reassemble as an npm package — a thin main package plus 9 platform packages, one of which aliases linux-arm64 for Android

## Bundle layouts

The Node pipeline checks that the package has a JS entry before applying the version-specific rewrites:

| Layout | Versions | Shape |
|--------|----------|-------|
| `single-cjs` | ≤ 2.1.241 | One ~28MB CommonJS bundle, patched as a single `cli.js` |
| `split-esm` | 2.1.242 through 2.1.337 tested | An ESM entry plus chunks importing each other through Bun's virtual filesystem (`/$bunfs/root/`, or `B:/~BUN/root/` on Windows) |
| `win32-x64` AOT | 2.1.339, .340, .341, .345, .346, .348, .349, .350 tested | No JS entry. See [Windows x64 AOT support and limits](docs/windows-x64-aot.md) for patch backends. Use `--all-supported` for a dry run of verified adapters. |
| `linux-x64` AOT | 2.1.348 tested, .349 and .350 observed | No JS entry. No Linux AOT patcher is provided. |

The boundary was bisected against the official binaries: 2.1.241 embeds 15 modules, 2.1.242 embeds 1391.

### Split-ESM rewrites

Applied directory-wide by `scripts/esm-chunk-patch.mjs`:

| Rewrite | Description |
|---------|-------------|
| E1 | Virtual-filesystem paths → specifiers relative to the referencing file (~100k–124k per platform). Both sides may be nested; the prefix is computed per file |
| E2 | Runtime paths — native modules and `fs.readFile` assets — get the same treatment. They stay where upstream puts them, beside the modules, so nothing has to move |
| E3 | `import.meta.require` (Bun-only) → a `createRequire` wrapper. Returns file *content* for `.md`/`.txt` and embedded `.mjs` source assets, matching Bun's text loader — since 2.1.246 bundled skills are pulled in that way, and Node would otherwise compile or execute them as JS |
| E4 | The Bun polyfill ships as `bun-polyfill.mjs`, imported first by `cli.js` and by the hooks worker, so `globalThis.Bun` exists before any module body runs |
| E5 | Since 2.1.250 modules `require()` each other at top level, and some of those close a cycle the import graph cannot break. Two layers: hoist the require to a bare `import` so the target evaluates first (clears ~90% of sites), and hand the rest a lazy stand-in that resolves on first touch. Returning `undefined` there is what broke startup in 2.1.259 |

## Compatibility patches

Applied by `scripts/node-compat-patch.mjs` — to the single `cli.js` on CJS builds, and to the matching modules on split builds.

| Patch | Description |
|-------|-------------|
| P1 | Build-machine paths baked in at compile time — `fileURLToPath("file:///home/runner/…")`, `createRequire(…)`, or a bare `__dirname` assignment — resolved at runtime instead. Matches both separators, since Windows builds bake in `D:\a\…` |
| P2 | `if (typeof Bun > "u") throw Error("Bun required")` → graceful `null`. Absent from recent versions; P6 covers it |
| P3 | Native module loads through the virtual filesystem → resolved relative to the package. Matched on the `.node` argument rather than the callee, which the minifier renames |
| P5 | `EMBEDDED_SEARCH_TOOLS` guard restored (env check + binary availability). macOS/Linux builds inline it to a literal, which forces shadow mode and hides the Grep/Glob tools; Windows builds keep the env read, so there the patch has nothing to do |
| P6 | Global `Bun` shim. Implements `spawn`, `file`, `listen`, `connect`, `serve`, `hash` (incl. `xxHash64`), `deepEquals`, `stdin`, `which`, `semver`, `YAML`, `TOML` (via `smol-toml`), `zstdDecompress`/`Sync` (embedded assets ship zstd-framed since 2.1.251), `stringWidth`/`stripANSI`/`wrapAnsi`; `JSONL.parseChunk` is deliberately `null` so callers take their own path, and `SQL`/`Terminal`/`WebView`/heap-snapshot APIs are guarded no-ops |
| P7 | Bundled `HttpsProxyAgent` exposed as `globalThis.__HttpsProxyAgent` — Node's `ws` needs an explicit agent to honour a proxy, unlike Bun |
| P8 | `AF_()` shadow function patched — the official binary impersonates `bfs`/`ugrep` through ARGV0 multicall, which under Node resolves from PATH via `which` instead |
| P9 | Package name rebranded so the built-in updater installs this package rather than the official Bun build |
| P10 | Virtual-filesystem path constants for the artifact runtimes and, since 2.1.229, the design-canvas template |
| P11 | Built-in plugin hooks modules load from the embedded scan. The source picks `isStandalone() ? embedded(module, scan(), folder) : {module, folder}`; with `Bun.isStandaloneExecutable` false (which the self re-exec, ripgrep-as-argv0 and install-method paths rely on) every built-in took the source-tree form, which reads a `hooks/register.ts` no package ships — and would need `Bun.Transpiler` to compile it. The conditional is reduced to its embedded branch. Since 2.1.282 ([#15](https://github.com/CometixSpace/claude-code/issues/15)) |
| P12 | The ripgrep resolver asks for the bundled `vendor/ripgrep` binary first. Upstream picks system rg when `USE_BUILTIN_RIPGREP` is off, then its own embedded rg when running as the Bun binary, then a bare `rg` from PATH. Under Node the embedded branch is dead, and the bundled rg was reached only because the PATH lookup went through `Bun.which`, which the polyfill answers with `vendor/ripgrep`. Windows builds since about 2.1.332 look the name up themselves, so the bundled rg went unused and Grep/Glob reported `ripgrep not found on PATH` wherever rg was not installed. The resolver now calls the polyfill's `__ccVendorRipgrep()` first and runs as upstream wrote it when that returns nothing (`USE_BUILTIN_RIPGREP=0`, or no bundled binary). This covers the Grep and Glob tools. In the Bash tool, upstream only aliases `rg` when the shell has none of its own, so a user's own `rg` there stays as it is |

Patch sites are declared in `scripts/patch-sites.mjs` and located by walking the AST with the same predicates the rewrite uses, across worker threads. With one `cli.js` a dead pattern showed up as a zero counter; across ~1800 minified modules it is indistinguishable from a file that never had it, so a required site that disappears fails the build. A marker that survives while every predicate stops matching is reported too — that is how the Windows path form was caught.

`scripts/bun-api-coverage.mjs` does the same for the polyfill: it collects every `Bun.*` the bundle calls, checks it against the shim loaded in a sandbox (including second-level members like `Bun.hash.xxHash64`), and reports which gaps are guarded and which are not.

## Search tools

Claude Code has two search paths, selected by `EMBEDDED_SEARCH_TOOLS`:

| Mode | Env setting | Search method | Requirements |
|------|------------|---------------|-------------|
| **Tool mode** (default) | unset | Grep/Glob Tool → ripgrep (bundled) | None |
| **Shadow mode** | `=true` | Bash `find` → bfs, `grep` → ugrep | bfs + ugrep installed |

In Tool mode the model uses the built-in Grep and Glob tools backed by bundled ripgrep. In Shadow mode, `find`/`grep` inside the Bash tool are redirected to bfs/ugrep. Setting the variable without those binaries present falls back to Tool mode.

```bash
# Tool mode (default, recommended)
claude

# Shadow mode (requires: brew install bfs ugrep)
EMBEDDED_SEARCH_TOOLS=true claude
```

## Package contents

Split-ESM builds keep upstream's own layout — modules, native libraries and assets all sit together, which is where the code looks for them:

```
cli.js                ESM entry point
chunk-*.js            Code-split modules (~1400–1800)
bun-polyfill.mjs      Bun globals, imported first
*.node                Native modules — see below
*.md, *.txt, *.mjs    Embedded skill prompts, templates, and source assets (2.1.246+)
*.min.js, *.asset     Artifact runtimes and the design-canvas template
sdk-tools.d.ts        SDK type definitions
vendor/
├── ripgrep/          Code search — added here, not shipped upstream
└── seccomp/          Linux sandbox (arm64 + x64)
```

Which native modules a package carries depends on the target — upstream builds most of them for one platform only:

| Module | Purpose | darwin | linux | win32 |
|--------|---------|:------:|:-----:|:-----:|
| `audio-capture` | Voice input | ✓ | ✓ | ✓ |
| `image-processor` | Image handling | ✓ | ✓ | ✓ |
| `computer-use-swift` | Screen capture / control | ✓ | | |
| `computer-use-input` | Synthetic input events | ✓ | | |
| `url-handler` | URL scheme registration | ✓ | | |
| `clipboard-napi` | Clipboard access | | ✓ | |

So a darwin package ships five, linux three and win32 two. Patch-site counts differ for the same reason, which is why the scanner checks that required sites exist rather than that a fixed number of them do.

`clipboard-napi` is loaded differently from the rest: the code tries the embedded copy first and falls back to a `vendor/clipboard-napi/<arch>-<os>/` lookup of its own. Keeping the extract's layout means the first path resolves, so the fallback never has to.

Assets stay compressed on disk where upstream compresses them; the loader sniffs the zstd magic and decompresses on read.

Single-CJS builds keep the older shape: one `cli.js` with native modules and assets under `vendor/`.

## Optional patches

The published package is a faithful port and changes no behaviour. `patcher/`
holds opt-in changes you can apply to an installed copy — one scan for any
number of them, every rewrite marked in place, and `restore` returning each
file to the bytes npm installed.

```bash
git clone https://github.com/CometixSpace/claude-code.git
cd claude-code/patcher && pnpm install
node bin/patch.mjs                 # pick interactively
node bin/patch.mjs apply --all     # or: apply <id...>, remove <id...>, restore
```

| Patch | What it does |
|---|---|
| `cleanup-period` | Keep transcripts 9999 days instead of 30 |
| `disable-collapse-read-search` | Tool calls on their own rows instead of a folded summary; todo/task tools, ToolSearch and thinking still fold |
| `enable-keybindings` | Ctrl+C exits instead of aborting the agent loop |
| `file-read-limit` | Read accepts files up to 100k tokens |
| `context-limit` | `CLAUDE_CODE_CONTEXT_LIMIT` sets the context window for any model |
| `classifier-model` | `CLAUDE_CLASSIFIER_MODEL` runs the auto-mode classifier on a cheaper model |
| `classifier-fail-open` | An unreachable classifier asks instead of denying |
| `transcript-dialog-replay` | Permission dialogs raised under Ctrl+O are no longer lost |
| `unlock-ultracode` | `/effort ultracode` on models that only advertise max effort |
| `enable-voice-mode` | Voice mode without claude.ai OAuth, plus a Voice mode row in `/config` |
| `voice-asr-backend` | Transcription through the bundled cometix-asr addon: ByteDance Doubao cloud ASR, not on-device (`CLAUDE_CODE_ASR=0` opts out) |
| `computer-use` | `CLAUDE_CODE_COMPUTER_USE=1` enables Computer Use without Max/Pro (interactive sessions, macOS) |

Upgrading the package replaces patched files. The picker remembers what was
applied and offers it again — one keypress puts it back.
Details, switches and caveats for each are in [`patcher/README.md`](patcher/README.md).

## Fork additions

`scripts/fork-patches.mjs` runs after the upstream split-ESM pass and holds what this fork adds. It lives in its own files so the weekly rebase onto upstream does not conflict. F1 failing stops the build. F2 and later passes follow minified shapes that move with upstream releases. When one no longer matches, that pass is skipped whole, with none of its edits and no runtime shim, so a release still ships without that one addition. The build log marks it `[!!] … SKIPPED`, and GitHub Actions shows a warning on the run. `FORK_PATCHES_STRICT=1` makes a skip fail the build instead.

| Id | What it does |
|---|---|
| F1 | The package's `cli.js` is a launcher, and the bundle's entry sits beside it as `cli-entry.js`. Since 2.1.327 plugin hooks modules are scanned in the main process with `vm.SourceTextModule`, which Node only has under `--experimental-vm-modules`. Without it, every hooks module containing a `/` is refused. When the class is missing, the launcher restarts Node with the flag: `execve` on POSIX, so the PID stays the same, and a child with inherited stdio on Windows (about 40 ms more at startup) |
| F2 | Dynamic Workflows on Node, **opt-in**. The four Bun-detector gates (admission, warm-up, availability, compile) refuse on Node with `unsupported_runtime`. With `CLAUDE_CODE_NODE_UNSAFE_WORKFLOWS=1` they pass; without it they behave exactly as upstream ships. Off by default because workflow scripts run in `node:vm`, which Node documents as not a security mechanism, so only enable it for workflows you trust. After [y-cruce/claude-code](https://github.com/y-cruce/claude-code) 16c7f9d |
| F4 | In headless mode (`-p`, stream-json) a plugin reload installs MCP clients while no turn is running, and a client's channel notification handlers were only registered at the next turn, so a channel's startup probes timed out. A second subscription next to the headless clients-change one registers the channel handler for every client on each change. Anchored on the handler's log string and the `registerChannelHandler` property, identifiers read from the AST; after y-cruce/claude-code a7f10d8, f7767c1 |
| F3 | A proxy set in Claude Code's settings now carries its requests on Node. The bundle computes the proxy per request (settings, env, proxy auth helper) and passes it to Bun's fetch as `proxy: url \| { url, headers }`, an option Node's fetch silently drops, so those requests went out direct. `templates/fork-fetch-proxy.mjs` wraps `globalThis.fetch` before the bundle starts and turns the option into an undici `ProxyAgent`: one agent per route (the four most recently used are kept, older ones are closed), absolute-form for `http:` origins and `CONNECT` for `https:`, `respectNoProxy: true` honours `NO_PROXY`. When the proxy URL is itself `https:`, the request's `tls` options also apply to the TLS session with the proxy. The pass reads `getProxyFetchOptions` across chunks. If it stops returning `{ proxy: { url, headers } }`, the pass and its shim are skipped with a warning; under `FORK_PATCHES_STRICT=1` the build fails instead. `node scripts/verify-settings-proxy.mjs <installed cli.js>` checks the result against the real bundle with a mock API and local proxies; the release `verify` job runs it, and passes it with a warning when F3 was skipped. Not covered: `tls` without a proxy (mTLS, custom CA for direct requests) and `unix` (`ANTHROPIC_UNIX_SOCKET`), which Node's fetch also ignores |
| F5 | Code Mode (2.1.323+) on Node, **opt-in** with `CLAUDE_CODE_NODE_UNSAFE_CODE_MODE=1`. Upstream admits the REPL tool only on its native Bun build: the runtime gate asks whether Bun is a standalone executable, the engine check loads `bun:jsc`, and since 2.1.334 three more checks (active, engine prime, `/clear` switch) call a Bun detector. With the variable set those five accept Node; without it each answers as before. `Bun.Transpiler` gets the `replMode` the REPL compiles its scripts with (top-level bindings persist across calls, top-level `await`, last expression returned), parsed by a copy of acorn shipped as `fork-acorn.cjs` and read on first use. **Node's `vm` is not a security boundary: a REPL script can escape the context and bypass permission rules and hooks.** Upstream's other requirements still apply: `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`, an accepted model and the server flag. Known gap: where the server turns on Code Mode's stricter check of model-written scripts, a function declared inside a top-level block (`if`, `try`) is refused; declare it at the top level of the script. After [y-cruce/claude-code](https://github.com/y-cruce/claude-code) 3e3ef73, f7065ea |

## Environment variables

This package and its patcher support the following environment variables.
Set them in the shell, or in the `env` block of `settings.json` to apply them
to every session. A variable marked **Requires patch** has no effect unless
that patch from [`patcher/`](patcher/README.md#environment-variables) is
applied.

| Variable | Default | Purpose |
|---|---|---|
| `CLAUDE_CLASSIFIER_MODEL` | unset (the conversation's model) | Model the auto-mode safety classifier uses to check tool calls, e.g. `claude-haiku-4-5-20251001`. **Requires patch** `classifier-model` |
| `CLAUDE_CODE_ASR` | `1` | Set to `0` to send voice through the stock Anthropic transport, which needs a claude.ai login, instead of the cometix-asr addon. **Requires patch** `voice-asr-backend` |
| `CLAUDE_CODE_COMPUTER_USE` | `0` | Set to `1` to enable Computer Use without the Max/Pro check or the server flag. Interactive sessions on macOS only. **Requires patch** `computer-use` |
| `CLAUDE_CODE_CONTEXT_LIMIT` | unset (each model's own window) | Context window in tokens for every model, e.g. `400000`. Only a positive finite number takes effect. **Requires patch** `context-limit` |
| `CLAUDE_CODE_FORK_VM_REEXEC` | unset | Internal; do not set. The launcher sets it when it restarts Node with `--experimental-vm-modules`, so a failed restart reports an error instead of looping |
| `CLAUDE_CODE_NODE_UNSAFE_CODE_MODE` | `0` | Set to `1` to let Code Mode (the REPL tool) run on Node. Takes effect only together with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`; with `-p`, pass both through `--settings`. REPL scripts run in `node:vm`, which is not a security boundary |
| `CLAUDE_CODE_NODE_UNSAFE_WORKFLOWS` | `0` | Set to `1` to let Dynamic Workflows run on Node. Workflow scripts run in `node:vm`, which is not a security boundary |
| `COMETIX_ASR_TRACE_FILE` | unset (no trace) | Path to a JSONL file that records each voice session event by event, for diagnosing a missing transcript. **Requires patch** `voice-asr-backend` |
| `COMETIX_DID` | unset (register once and cache the ID) | Registered cometix-asr device ID. When set, the addon skips registration at `log.snssdk.com` and writes no `~/.cache/cometix-asr/did.json`; a made-up ID fails authentication. **Requires patch** `voice-asr-backend` |
| `EMBEDDED_SEARCH_TOOLS` | `false` | Set to `true` to route `find` and `grep` in Bash to bfs and ugrep instead of the Grep and Glob tools. See [Search tools](#search-tools) |
| `FORK_PATCHES_STRICT` | `0` | Build time only. Set to `1` to fail the build when a fork pass (F2 and later) no longer matches, instead of skipping it with a warning |
| `NO_PROXY` | unset | Comma-separated hosts that bypass the proxy configured in Claude Code's settings |
| `NODE_COMPILE_CACHE` | `cometix-claude-code/node-compile-cache` in the user cache directory | Directory for Node's compile cache. The user cache directory is `%LOCALAPPDATA%` on Windows, `~/Library/Caches` on macOS, and `$XDG_CACHE_HOME` (falling back to `~/.cache`) on Linux |
| `NODE_DISABLE_COMPILE_CACHE` | `0` | Set to `1` to turn off Node's compile cache |
| `USE_BUILTIN_RIPGREP` | `1` | Set to `0` to use `rg` from `PATH` instead of the bundled ripgrep |

## Releases

`.github/workflows/release.yml` builds a version on demand (`workflow_dispatch`), publishes the platform packages plus the main package to npm, and attaches the tarballs to a GitHub release. A failed platform publish fails the job rather than leaving the main package pointing at versions that were never published.

## License

This project redistributes Claude Code under [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance). Vendored dependencies keep their own licenses (ripgrep: Unlicense/MIT, seccomp: Apache-2.0).
