# Claude Code Windows x64 的 AOT 补丁方案

2026-12-17 更新，仅 `win32-x64`。AOT 路线已在八个官方发行版上验证 **6 个原生代码补丁适配器和 1 个伴随 mod**，共 14 个旧补丁中仍有 7 个不支持。局部反编译不是完整 JS 还原，不能用 Node 执行恢复的片段。`2.1.337` 仍是本仓库最后验证过的 Windows Node 发行版。实验不修改已安装的 Claude Code，也未接入自动发布。

## 快速使用

在仓库根目录安装本项目及 `patcher` 的依赖。输入必须是官方 `@anthropic-ai/claude-code-win32-x64` 平台包里的 `package/claude.exe`，不是主包的占位文件。先查看各补丁的 Windows 后端和限制。默认操作只试算，不写文件。下列命令会列出后端并试算全部支持项。

```bash
mkdir -p tmp/aot-demo
npm pack --ignore-scripts --pack-destination tmp/aot-demo @anthropic-ai/claude-code-win32-x64@2.1.350
tar -xzf tmp/aot-demo/anthropic-ai-claude-code-win32-x64-2.1.350.tgz -C tmp/aot-demo package/claude.exe
node scripts/aot-patch.mjs --list
node scripts/aot-patch.mjs tmp/aot-demo/package/claude.exe --js
node scripts/aot-patch.mjs tmp/aot-demo/package/claude.exe --all-supported
```

`--js` 只打印脚本能恢复的表达式和受限投影，不是可运行的 `cli.js`，也不代表所有 14 个补丁都能识别。`--list` 列出 `aot`、`mod` 和 `unsupported` 后端及原因。`--all-supported` 在内存中应用全部可用适配器、重新解码并运行旧 AST 验证规则。默认不写文件。若未设置 `CLAUDE_CODE_CONTEXT_LIMIT`，`context-limit` 会报告为 inactive，不会应用。也可用一个或多个 `--patch <id>` 明确选择。

`context-limit` 在编译时读取 `CLAUDE_CODE_CONTEXT_LIMIT`，传整数值才能启用该补丁。在 Windows Git Bash 中可以这样设置。

```bash
CLAUDE_CODE_CONTEXT_LIMIT=456789 node scripts/aot-patch.mjs tmp/aot-demo/package/claude.exe --all-supported
CLAUDE_CODE_CONTEXT_LIMIT=456789 node scripts/aot-patch.mjs tmp/aot-demo/package/claude.exe --all-supported --out tmp/aot-demo/local.exe
node scripts/aot-patch.mjs tmp/aot-demo/local.exe --restore --out tmp/aot-demo/restored.exe
```

**写入会使副本的 Authenticode 签名失效。** `--out` 必须显式选择补丁，输出 EXE、旁边的 `.undo.json` 和可能生成的 `.mods` 目录都必须不存在。恢复也写新文件，不覆盖输入。CLI runner 每次从原件生成临时副本并自动加载 `limit-cards` 伴随 mod。

```bash
CLAUDE_CODE_CONTEXT_LIMIT=456789 node scripts/aot-run.mjs tmp/aot-demo/package/claude.exe --all-supported -- --version
```

离线行为验证脚本使用本地 Messages API mock 对照官方原件和补丁副本。它检查文件读取上限、编译后的上下文窗口、会话清理以及 `ultracode` 请求值。脚本不会访问 Anthropic，也不验证交互式 TUI。运行下面两条命令即可复验。

```bash
CLAUDE_CODE_CONTEXT_LIMIT=456789 node scripts/aot-patch.mjs tmp/aot-demo/package/claude.exe --all-supported --out tmp/aot-demo/patched.exe
node scripts/verify-aot-behavior.mjs tmp/aot-demo/package/claude.exe tmp/aot-demo/patched.exe
```

写入只接受下表八个官方原件的 SHA-256。新版本可以先只读检查。不能仅凭版本号、找到字符串或一次扫描成功就把新哈希加入允许列表。不能在已有补丁的文件上叠加。要改选择，从原件重新生成。恢复会核对副本哈希、每处数据和还原后的官方哈希。旁边的记录丢失时，直接使用保留的原件。手动运行带 `.mods` 的副本时，须传 `--plugin-dir <副本>.mods`。runner 会自动传入。本地插件未提供许可证，当前状态不能提交到插件目录。

## 局部反编译的依据

`scripts/windows-bun.mjs` 检查 PE32+、AMD64、旧 `.bun` 节或新版连续的 `.bundata`、`.buncode`、`.bundata` 三节，再检查 Bun trailer 与 `CompiledProgramRecord`。`scripts/win32-aot.mjs` 按 [WebKit AOT 映像格式](https://github.com/oven-sh/WebKit/blob/dc3a5b4749b39ac2fce71e122719c504b017550e/Source/JavaScriptCore/aot/image/AOTImageFormat.h#L215)读取 `BUNAOT01` 格式 5 的 27 个区段或格式 6 的 28 个区段。八版的 `IsObfuscated` 均为真，`functionSources`、`quotedSourceGroups`、`quotedSourceRows`、`quotedSourceText` 四个计数全部为零。编译器的 [shouldOmitFunctionSources](https://github.com/oven-sh/WebKit/blob/dc3a5b4749b39ac2fce71e122719c504b017550e/Source/JavaScriptCore/aot/image/AOTFunctionSources.cpp#L128) 明确在混淆模式下省去函数源文本。不能从这些空表直接导出原模块。

`scripts/win32-aot-sites.mjs` 只识别已验证的 x64 指令序列。用 `FunctionStarts` 约束函数边界，利用[对象分配记录、形状与字段槽](https://github.com/oven-sh/WebKit/blob/dc3a5b4749b39ac2fce71e122719c504b017550e/Source/JavaScriptCore/aot/object/AOTLayoutData.h#L303)和[字符串记录](https://github.com/oven-sh/WebKit/blob/dc3a5b4749b39ac2fce71e122719c504b017550e/Source/JavaScriptCore/aot/image/AOTImageText.cpp#L213)恢复有机器码依据的表达式。`fn_` 和 `slot_` 是根据映像函数编号、静态槽位移生成的名字，不是原变量名或可执行实现。脚本不需要旧版源码来生成结果。

- `enable-keybindings` 从 `Global` 上下文反查 `bindings` 对象，按槽位关联 11 个键值。只把目标 `ctrl+c` 绑定从 `app:interrupt` 改成已有的 `app:exit`，不改可选 feature flag，也不对会话中的其他快捷键作承诺。
- `file-read-limit` 定位 `defaultFileReadingLimits` 的 `maxSizeBytes` 和 `maxTokens` 默认槽，仅将读取回退的 25,000 改为 100,000。不修改共享常量和显式配置分支。
- `cleanup-period` 只改清理函数实际使用的默认期限。用户显式 `cleanupPeriodDays` 仍优先。
- `context-limit` 把 `CLAUDE_CODE_CONTEXT_LIMIT` 整数编译进模型上下文窗口解析结果，范围 1 至 2,147,483,647。设置是每次编译时读取，不是启动后动态读取。
- `disable-collapse-read-search` 对三个识别点共八处指令作等长改写，覆盖实际读搜结果处理和 task helper 分支。没有模拟完整交互 UI。
- `unlock-ultracode` 只允许客户端请求 `xhigh`，保留服务端明确拒绝缓存检查。这不代表服务端账户获得该能力。
- `limit-cards` 不改 EXE，生成只读 `/limit-cards` companion mod。它使用官方 mod API 的不透明授权句柄和遵循非必要流量退出策略的 HTTP 接口。只显示信息，不执行重置。需要加载生成的 `.mods` 目录。

在 `2.1.350` 上，键位补丁和读搜折叠补丁通过指令识别、写入、重新解码和恢复检查，但本次没有在交互 TUI 中验证快捷键或折叠显示。`limit-cards` mod 可生成且 runner 会加载它。本次没有在 `2.1.350` 中执行 `/limit-cards` 命令。

`scripts/aot-patch.mjs` 把受限投影送入原 `scanPatch`，用未修改的 JSON 规则和 `compileEdit`/`applyEdits` 生成目标逻辑，再映射至经过验证的机器码位置。投影是识别和校验用的，不是原始源码。全部改写后重新解码，核对函数、对象形状、目标字节及 AST 验证规则。缺失、重复、未知指令、重叠或验证失败都不能写副本。对大小 N 的 EXE，解析、扫描和哈希时间 O(N)，整文件缓冲空间 O(N)。

## 本地验收

| Windows 包 | AOT 函数数 | 快捷键函数编号 | 读取上限函数编号 | 七项支持项、12 处默认编辑或 13 处含 context-limit、回读与逐字节恢复 |
| --- | ---: | ---: | ---: | --- |
| 2.1.339 | 287,380 | 35,806 | 79,689 | 通过 |
| 2.1.340 | 290,180 | 40,318 | 80,874 | 通过 |
| 2.1.341 | 295,620 | 40,982 | 82,400 | 通过 |
| 2.1.345 | 300,874 | 41,524 | 84,906 | 通过 |
| 2.1.346 | 303,257 | 40,820 | 85,050 | 通过 |
| 2.1.348 | 310,970 | 41,275 | 86,188 | 通过 |
| 2.1.349 | 314,032 | 76,972 | 28,462 | 通过 |
| 2.1.350 | 314,032 | 76,972 | 28,462 | 通过 |

八版各自的七项支持项组合均通过重新解码、写入副本和逐字节还原。恢复后 8/8 SHA-256 与官方原件一致。`--all-supported` 未设置 `CLAUDE_CODE_CONTEXT_LIMIT` 时会写入 12 处原生编辑。设置有效值后写入 13 处。八版的 11 个 `Global` 键值都与 `2.1.337` 的 `chunk-z0vtgbmd.js` 展开对象逐项一致。函数号只记录实验结果，不参与匹配。拒绝路径覆盖旧 JS 版、ARM64、截断文件、未知格式、无效分区、指令漂移、未知原件、重复或不支持的补丁、覆盖已有文件、回滚记录不匹配。

最终本地 `pnpm test` 结果为 308 项通过、0 项失败、0 项跳过。新增两项测试分别覆盖 Windows Bun 分区读取和 AOT v5/v6 映像验证。没有删除或改写现有测试。

`2.1.346` 七项支持项组合副本 SHA-256 为 `ea180378c9d0db54138622a137d97148be29cf2c7ed3c057dd8c04850a1122dc`。`2.1.348` 含 `context-limit` 的副本 SHA-256 为 `f1bf4c6b4353f8a5fe1d079c4fa94c8c1b1feb886ec11be393c8c14feab180a8`。`2.1.349` 含 `context-limit` 的副本 SHA-256 为 `acfcce213c430b3f235b39235fc363fb2b6153568a0ff31717a9ddff1be28c53`。`2.1.350` 含 `context-limit` 的副本 SHA-256 为 `799b974394823d17a6855a494859b4346267470382d6547297c6233d4546afb9`。行为检查使用独立临时目录和 localhost mock，没有访问真实账户或服务。

- `2.1.346` 本地 Messages API mock 中，原件 `Read` 返回 448 行。副本返回 1,000 条编号行及末尾标记。显式设置 `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS=25000` 后回到 448 行。输入文件 190,014 字节，mock 固定报告 64,000 tokens。行数只适用于此夹具。
- `2.1.348` 本地 Messages API mock 报告 34,216 tokens。原件读取 528/851 行，显示 25,000 token 上限。副本读完 851 行和末尾标记。显式设置 `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS=20000` 后，原件与副本都读取 422/851 行。
- `2.1.349` 的同一 mock 中，原件读取 528/851 行，patched 副本读完并含末尾标记。显式设置 20,000 token 后，原件和副本都读取 422/851 行。context window 从 200,000 改为 456,789。模型请求 effort 从 `high` 改为 `xhigh`。清理策略、显式读取上限覆盖和六个原件/副本场景均通过。
- `2.1.350` 的六个场景也通过同一 mock。原件读取 528/851 行，patched 副本读完并含末尾标记。显式设置 20,000 token 后，原件和副本都读取 422/851 行。context window 从 200,000 改为 456,789。模型请求 effort 从 `high` 改为 `xhigh`。
- 同一 mock 中，原件的模型窗口为 200,000。设 `CLAUDE_CODE_CONTEXT_LIMIT=456789` 编译的副本窗口为 456,789。无效启动环境变量不会改变编译时数值。对 `claude-opus-4-6` 请求 `ultracode` 时，原件发出 `high`，副本发出 `xhigh`。
- 保留期测试使用 1、14、45 和 11,000 天的记录。默认值下原件保留 1、14 天的记录，副本还保留 45 天记录。设 `cleanupPeriodDays: 7` 后，两者都只保留 1 天记录。
- companion mod 的离线 tests 在 `2.1.339`、`.340`、`.341`、`.345` 和 `.346` 上各 3/3 通过（总计 15/15），覆盖 mock 授权、请求方法/目标/认证、文本与 JSON 展示和 HTTP 错误。未调用真实 usage API。官方验证器警告 manifest 缺许可证，mod 只适合本地实验。`2.1.350` 的生成 handler 通过了本地测试，覆盖正常表格、JSON、无效参数、未授权与 HTTP 错误，均使用 mock API。未在 Claude 插件宿主或交互 TUI 中执行 `/limit-cards`。
- `2.1.346` 工作区信任页测试未授权访问。原件按 `Ctrl+C` 再按 `Ctrl+D` 留在页面。副本提示 `Ctrl+D` 再退出。没有测试活跃会话中的 Ctrl+C 中断语义。`2.1.350` 未做交互 TUI 验收。

## 为什么 Release 失败

[失败的 Windows 构建](https://github.com/silverwolf-x/claude-code/actions/runs/48889246395/job/150351302426) 使用提交 `1732286`。`check` 当时自动选到 `2.1.341`，`Build package` 下载成功，随后报 `ENOENT: .../extract/win32-x64/cli.js`。测试和 `native` 作业成功，未进入发布。上一次成功的 Windows 包是 [v2.1.337](https://github.com/silverwolf-x/claude-code/releases/tag/v2.1.337)。

1. `.github/workflows/release.yml:45` 从 npm 解析版本，`:145` 调用构建脚本。脚本默认从 Claude CDN 下载 EXE。换成 `--source npm` 得到相同的文件。
2. `scripts/fetch-and-process.mjs:249` 把所有 `>= 2.1.242` 都当 split ESM。`scripts/bun-sea-extract.mjs:63` 读到了入口 ID，却没有读 Bun 的编译标志。
3. `scripts/extract-worker.mjs:43` 仅写非空模块，空入口被静默略过，仍以成功退出。父进程在 `scripts/fetch-and-process.mjs:262` 没有使用 worker 返回的数量，`:268` 只检查旧路径，默认新路径一定存在。`scripts/verify-node-compat.mjs:126` 读文件时才暴露问题。P12 和可选补丁尚未执行。

修改前，同一 worker 处理 `2.1.341` 和 `2.1.346` 时分别写出 151 和 153 个文件，两种 `cli.js` 路径都不存在，调用 `verifyNodeCompat` 均得到同一行的 `ENOENT`。现有 worker 在写文件前检查入口和编译标志，父进程读取本次实际写出数量与入口，不再猜路径或误用旧目录。`2.1.341` 现在明确报 `UNSUPPORTED_LAYOUT: … Bun AOT, flags=0x417f, entry=B:/~BUN/root/cli, bytes=0`。`2.1.337` 写出 4,484 个文件且兼容检查 `fatal=0`。**这是明确诊断，不是恢复了新版 Node 发布。**

`2.1.348` 的[最终 Release dry-run](https://github.com/silverwolf-x/claude-code/actions/runs/49866231766) 中，`check`、`native` 和两组测试成功。Linux 和 Windows 的构建都以 `UNSUPPORTED_LAYOUT` 停止，因为 AOT 入口源码长度为零。`verify` 与 `release` 跳过，没有产出可安装包。

当前远端提交 `50432ce` 上手动触发的[最新 Release dry-run](https://github.com/silverwolf-x/claude-code/actions/runs/49900988779) 解析到 `2.1.350`。`check`、`native` 和两组测试成功。Linux 和 Windows 的构建都以 `UNSUPPORTED_LAYOUT` 停止，因为 AOT 入口源码长度为零。`verify` 与 `release` 跳过。唯一上传的 artifact 是 `cometix-native`，不是 Claude Code 安装包。这验证了失败诊断和 fail-closed 路径，不算编译成功。

## 实包证据

通过 `npm pack --ignore-scripts` 获取[主包](https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.350)和 [Windows 平台包](https://registry.npmjs.org/@anthropic-ai/claude-code-win32-x64/2.1.350)。主包的 `bin/claude.exe` 只有 1,078 字节，是安装占位文件。真正的程序是平台包的 `package/claude.exe`。Windows 平台包可以在临时 npm prefix 安装，但这个二进制包本身没有 `claude` 命令入口。表中各版本压缩包的 `sha512` 和 EXE 的 `sha256` 匹配 npm 元数据与对应版本的官方 CDN 清单，例如 [2.1.350 清单](https://downloads.claude.ai/claude-code-releases/2.1.350/manifest.json)。npm 的 Windows 版本列表中，`2.1.337` 之后直接是 `2.1.339`。

截至 2026-12-17，主包和 Windows 平台包的 npm `latest` 均为 `2.1.350`。平台包 `dist.integrity` 为 `sha512-zQo8qj8zKT82MBOLI5CL7dUjHuOrBh9B3A6wBy5kN9BA2jRXBzvNE/YbYAZABhkKf3xfO7XtyY4r5stt8Rb9oQ==`。将官方主包安装到项目内的临时 npm prefix 后，postinstall 安装了 Windows 平台二进制。EXE 为 319,077,536 字节，SHA-256 为 `e368066772bf3fa0489a586d965cd6317036aed1fea0ac6139b854629b0ba876`，与官方 CDN manifest 的 checksum 一致。通过安装后的 `claude` shim 和 EXE 直接运行，`--version` 均返回 `2.1.350 (Claude Code)`，`--help` 返回 `Usage: claude [options] [command] [prompt]`。通过 `aot-run.mjs` 运行全部可支持适配器的副本也返回相同版本，并清理了 runner 临时目录。该安装来自官方 npm 包，不是 GitHub Action 产物。

| 版本 | SEA 模块 | 非空 JS / JS 记录 | `chunk-*.js` | 入口源码字节 | AOT 映像字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2.1.337 | 4,484 | 4,232 / 4,232 | 4,229 | 32,994 | 无 |
| 2.1.339 | 153 | 0 / 4 | 0 | 0 | 202,162,176 |
| 2.1.340 | 153 | 0 / 4 | 0 | 0 | 204,226,560 |
| 2.1.341 | 155 | 0 / 4 | 0 | 0 | 207,896,576 |
| 2.1.345 | 157 | 0 / 4 | 0 | 0 | 211,222,528 |
| 2.1.346 | 157 | 0 / 4 | 0 | 0 | 212,713,472 |
| 2.1.348 | 160 | 0 / 4 | 0 | 0 | 217,939,968 |
| 2.1.349 | 157 | 0 / 5 | 0 | 0 | 220,086,272 |
| 2.1.350 | 157 | 0 / 5 | 0 | 0 | 220,086,272 |

[Anthropic 2.1.339 发布说明](https://github.com/anthropics/claude-code/releases/tag/v2.1.339)确认改用 AOT，忽略 `BUN_INSPECT` 和大部分 `BUN_OPTIONS`。2.1.339 至 2.1.346 的 PE 使用 `.bun` 节。2.1.348 至 2.1.350 将 Bun 数据拆成连续的 `.bundata`、`.buncode`、`.bundata` 三节。八版入口源码字节和普通字节码长度均为零。根据 [Bun 的 Offsets / Flags](https://github.com/oven-sh/bun/blob/ab8007bad4ec0105906df01cfcd67a828e79fb38/src/standalone_graph/StandaloneModuleGraph.rs#L1188)，`flags = 0x417f` 含 `HAS_COMPILED_PROGRAM`（位 14）。按[编译程序记录](https://github.com/oven-sh/bun/blob/ab8007bad4ec0105906df01cfcd67a828e79fb38/src/standalone_graph/compiled_program.rs#L69)取得映像，八份开头均为 `BUNAOT01`。记录中的 `src/entrypoints/cli.js` 是路径元数据，不是另一个可提取的文件。

`2.1.346` 的 Windows EXE 为 309,195,424 字节，SHA-256 为 `04bb534359956e47bd24441143fa86687b55054b6fc4ed7951ae7428589a655a`，与 `@anthropic-ai/claude-agent-sdk-win32-x64@0.3.346` 内的 EXE 完全一致。`2.1.348` 的 Windows EXE 为 316,988,064 字节，SHA-256 为 `1884bd6f1669c573bb158d6ccb9561fbd0f041f24eb67fa0897cca8c02c8c3fa`。`2.1.349` 和 `2.1.350` 的 Windows EXE 分别为 319,077,536 字节，SHA-256 分别为 `20764bae3e69f9ed86146425f012024e427bc4778011228ef5161dcd7c4af9e5` 和 `e368066772bf3fa0489a586d965cd6317036aed1fea0ac6139b854629b0ba876`，均与 npm 包及其官方清单一致。换 SDK 不能取回原 CLI 的 JS 模块树。不能通过重命名入口、生成空 `cli.js`、关闭校验或调整 Acorn 匹配器来恢复这棵树。

## 旧 Node 线对照

- **旧线仍能改源码。** 用当前仓库处理 `2.1.337` 的 Windows 包，Node 兼容检查无 fatal，P12 命中 1 个文件，F1–F5 均报告 `[OK]`。`cleanup-period`、`file-read-limit`、`disable-collapse-read-search`、`enable-keybindings`、`transcript-dialog-replay` 实际改写 6 个文件，验证问题 0 个，`restore` 后 6/6 SHA-256 复原。这是改写与回滚验证，不是五项交互行为验收。ESM 扫描仍计到 1 个 `/$bunfs/root/` 字面量。
- **直接改 EXE 有代价。** 只在 `2.1.346` 临时副本的 AOT 映像内等长修改一处 `--help` 文案，输出恰好只改变这一处，版本不变。`Get-AuthenticodeSignature` 从 `Valid` 变成 `HashMismatch`。只证明该文案可改，不能推导出函数逻辑可移植。官方 `install.cjs` 优先创建硬链接，直接改安装文件还可能同时改到平台包。默认发行不要修改、替换或伪装原签名 EXE。

## 14 个旧补丁的 Windows 覆盖

| 补丁 | 后端 | 已验证行为或不支持原因 |
| --- | --- | --- |
| `cleanup-period` | AOT | 默认 30 改为 9999 天，显式配置优先 |
| `context-limit` | AOT | 编译时 `CLAUDE_CODE_CONTEXT_LIMIT` 覆盖任意模型的窗口解析值 |
| `disable-collapse-read-search` | AOT | 三个识别点的 8 处本机码改写。未做完整交互 UI 验收 |
| `enable-keybindings` | AOT | 全局默认 Ctrl+C 绑定改为退出。不触碰 feature flag |
| `file-read-limit` | AOT | 读取回退默认值 25k 改为 100k，显式值仍优先 |
| `unlock-ultracode` | AOT | 客户端请求 xhigh。保留服务端拒绝检查 |
| `limit-cards` | mod | 只读显示用量额度信息。不重置额度，需显式加载 `.mods` |
| `classifier-fail-open` | 不支持 | 网络故障时把权限分类从 deny 改为 ask，涉及权限语义，未适配 |
| `classifier-model` | 不支持 | 未验证安全分类器两阶段模型绑定。不改变分类策略 |
| `computer-use` | 不支持 | 旧补丁绕过订阅/feature gate，且无经验证的 Windows 实现 |
| `enable-limit-reset` | 不支持 | 需要改变 essential traffic opt-out 流程和额度重置确认 |
| `enable-voice-mode` | 不支持 | 依赖登录、服务端可用性和原生设置 UI。不绕过门槛 |
| `transcript-dialog-replay` | 不支持 | 需要实现取消、回复、待处理事件和重放状态机。公开 mod API 未提供该接口 |
| `voice-asr-backend` | 不支持 | 需要原生 ASR 扩展和音频传输，并依赖未适配的 voice gate |

`--all` 会拒绝任何不支持的补丁。`--all-supported` 明确只处理上述七项，并在 stderr 报出跳过的 ID。旧 JS 路线继续保留至最后验证版 `2.1.337`。不能把它的补丁结果外推到 AOT 版。新增功能优先使用[官方 hooks](https://code.claude.com/docs/en/hooks)或插件，但不能用 hook 伪造任意内部 UI、权限流程或原生功能。

## 发布边界（CI 未修改）

1. Node 还原路线仅有 `2.1.337` 的 Windows 验证证据。它不自动取得新版修复，也不可标成新版。
2. AOT patcher 当前是独立的 Windows x64 实验命令，未接入 `release.yml`、`weekly-release.yml` 或 GitHub Releases。任何原生编辑都会使 Authenticode 签名失效。不能替换已安装文件或宣称可安全自动升级。
3. 发布前仍需在干净 Windows 用户目录完成安装、签名、真实交互、插件和代理、升级与回滚验收。当前本地 mock 的覆盖不等于这些集成测试。
