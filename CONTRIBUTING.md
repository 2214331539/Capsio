# Contributing to Capsio

欢迎贡献代码、文档、翻译、可复现的 Bug 报告与可公开分发的科研示例。中文和英文 Issue / PR 均可。参与前请阅读[行为规范](CODE_OF_CONDUCT.md)。

Contributions in Chinese or English are welcome. Small fixes can go directly to a pull request. Discuss new features, dependencies, data formats, and permission changes in an issue first. Contributions are distributed under the project's Apache-2.0 license; contributors retain their copyright. No CLA or copyright assignment is required.

## 选择一个任务

先搜索 [Issues](https://github.com/2214331539/Capsio/issues)，避免重复报告。提交新需求时描述实际任务、当前障碍和期望结果。小修复可直接发 PR；新页面、架构、数据迁移或权限变更先讨论范围，避免完成大量工作后无法合入。

适合首次贡献的工作包括：改进文档、补充翻译、修复已复现的焦点与键盘问题、完善错误提示，以及补充有意义的回归验证。任务未被认领时，可以说明准备采取的方案，不需要等待分配权限。

## 准备开发环境

桌面构建支持 Windows x64 与 macOS 14+ Apple Silicon。共同依赖为 Node.js 24 LTS、pnpm 10.11.0、Rust stable、Git 和 Python 3。Windows 另需 MSVC C++ Build Tools 与 WebView2；Mac 另需 Xcode Command Line Tools（`xcode-select --install`），使用原生 arm64 Node / Rust。当前不构建 Intel 或 Universal 包。

Fork 仓库，克隆自己的 fork，再添加上游：

```powershell
git clone https://github.com/YOUR-USERNAME/Capsio.git
cd Capsio
git remote add upstream https://github.com/2214331539/Capsio.git
git switch -c fix/describe-the-change
corepack enable
corepack prepare pnpm@10.11.0 --activate
pnpm install --frozen-lockfile
pnpm start
```

`YOUR-USERNAME` 替换为你的 GitHub 用户名。默认分支与 PR 目标统一为 `main`。开始任务前先同步上游 `main`，再创建短期分支。

## 分支与合并

`main` 是唯一长期分支，保持可构建、可发布，不设置 `develop`。维护者和自动化助手直接在 `main` 上提交，流程见[开发与验收流程](docs/开发流程/开发与验收流程.md)。外部贡献者从 `main` 创建任务分支，通过 PR 合入：

| 分支 | 用途 | 示例 |
| --- | --- | --- |
| `main` | 唯一长期主分支 | 从这里创建发行标签 |
| `feat/<topic>` | 新功能 | `feat/paper-search` |
| `fix/<topic>` | 修复与热修复 | `fix/pdf-note-rename` |
| `docs/<topic>` | 文档 | `docs/getting-started` |
| `chore/<topic>` | 构建、依赖与维护 | `chore/release-0.3.0` |
| `refactor/<topic>`、`test/<topic>` | 重构与验证 | `test/workspace-save` |
| `codex/<topic>` | 自动化助手需要并行时的临时分支，当天合回 `main` | `codex/windows-alpha-release` |

分支名使用小写英文和连字符，可加入 Issue 编号。提交与 PR 标题使用 `feat:`、`fix:`、`docs:`、`chore:`、`refactor:` 或 `test:` 前缀。破坏兼容性的改动需显式说明。

外部 PR 合并前必须通过 `Windows checks / windows` 和 `macOS checks / Apple Silicon build and native verification` 并解决讨论，由维护者审阅后 squash merge，合并后删除任务分支。任何人都不强推或删除 `main`。GitHub 服务端保护是否可强制执行取决于仓库可见性和套餐，不能用书面约定代替实际保护。

发布流程与故障处理见[版本发布说明](docs/技术方案/版本发布与分支管理.md)。

首次启动或构建会下载固定版本的 Agent 引擎并生成协议类型。请使用 `pnpm run build` 准备资源后再运行检查；仅执行 `pnpm install` 不会生成这些文件。`pnpm dev` 是隔离的前端预览，仍会执行资源准备脚本，不能验证原生能力。

开发构建使用源码目录旁边的 `CapsioDevData/`，所有工作树共用；`pnpm dev:data` 查看它和正式数据的位置。自动测试必须使用临时目录或夹具，不能拿真实研究项目、模型密钥或浏览器资料作测试数据。

## 代码边界

- 先读 [AGENTS.md](AGENTS.md)、[ARCHITECTURE.md](ARCHITECTURE.md)（代码分层、命令注册、错误约定）、[文档索引](docs/README.md)和相关目录内的说明。
- 前端按层组织，只能引用下层；只有 `src/platform/` 接触 Tauri。`pnpm lint` 会拦下越层引用和平台层以外的 Tauri 引用。
- 组件用 `useWorkspaceStore()` 取工作区 store，不通过参数往下传；跨组件通知用 `platform/events.ts` 的事件表；localStorage 的键名登记在 `domain/storage-keys.ts`。
- 原生权限与 IPC 变更同时检查 Rust 命令、`build.rs`、capabilities 和调用端；`command_registry` 测试会检查三处是否一致。需要按种类判断的 Rust 错误用 `AppError`（`src-tauri/src/error.rs`）。
- 文件保存、PDF 与笔记配对、冲突检查、运行身份及进程终止属于数据保护契约，不得绕过。
- UI 复用现有 primitives、语义变量与 [UI/UX 规范](docs/UI-UX/README.md)。主题或页面切换不能清空草稿、会话或运行状态。
- 错误、未实现功能和权限拒绝必须如实显示；不得用模拟成功、假数据或静默降级替代真实行为。
- 新依赖需要说明用途、许可、平台影响和体积。保留上游版权；不得提交无权再分发的论文、数据集或代码。

## 验证改动

在准备好资源的 checkout 中运行：

```powershell
pnpm check
pnpm lint
pnpm format:check
pnpm test --maxWorkers=2
pnpm test:server
pnpm test:ui
cargo fmt --all --check
cargo test --workspace --locked -- --test-threads=1
cargo clippy --workspace --all-targets --locked -- -D warnings
git diff --check
```

前端格式遵循 Prettier；可以对修改的文件运行 `pnpm exec prettier --write <files>`。不要为小修复重排无关文件。

`pnpm test:ui` 会启动一个临时 Vite 服务，依次运行协作、实验、Git、阅读器、AI 助手、笔记六组夹具检查，完成或失败后关闭它自己创建的服务。可用 `pnpm test:ui reader` 这样的写法单独运行一组（`collaboration`、`experiments`、`git`、`reader`、`assistant`、`notes`）。已有预览服务可通过 `CAPSIO_UI_URL` 复用，脚本不会关闭该服务。报告和截图写入已忽略的 `.test-artifacts/`。

浏览器验证使用受 pnpm lockfile 管理的 Playwright（Apache-2.0，仅开发依赖，不打包进应用）。Windows 默认使用已安装的 Edge；其他平台先执行 `pnpm exec playwright install chromium`。`CAPSIO_BROWSER_CHANNEL=chromium` 选择 Playwright 浏览器，`CAPSIO_BROWSER_PATH` 可以指定本机浏览器路径。CI 使用 Chromium，不依赖开发者私有的 `.test-tools/` 目录或固定 C 盘路径。上述测试不会请求真实模型服务。

根据改动选择验证：文档只检查事实和链接；行为变更补能发现回归的测试；原生文件、进程、浏览器及窗口行为还需桌面验证。测试记录说明真实调用和夹具的区别。没有验证的平台或场景应在 PR 中明确标注。

CI 会运行 Windows 与 Apple Silicon 构建和回归检查；Mac 的 DMG 与受控原生浏览器验证在一次性 runner 中运行。远程模型的真实效果、安装升级、长任务、窗口交互及数据恢复不能仅靠 CI 声称通过。

## 提交 Pull Request

1. 一个 PR 解决一个连贯问题，保持修改范围易于审阅。
2. 标题说明结果，例如 `fix: preserve paper notes when renaming a PDF`。
3. 描述触发条件、改后的行为、验证方式及数据兼容性；UI 改动附脱敏截图。
4. 更新受影响的使用说明与功能边界，不把设计目标标成已完成。
5. 接受审阅后补充修改。维护者负责最终合入，贡献量不自动获得发布权限。

禁止提交模型密钥、访问令牌、个人数据、应用运行目录、依赖目录和编译产物。AI 辅助贡献与其他贡献遵循同样规则：提交者需要理解、验证修改并确认来源许可，不要求上传私人提示词或对话记录。

## 许可与贡献归属

提交贡献表示你有权提供这些内容，并同意其按本仓库 [Apache-2.0](LICENSE) 条款分发；明确标注的第三方内容继续遵循其原始许可。贡献者保留版权，不要求版权转让或额外 CLA。复制或改编第三方内容时，需要注明来源、版本、许可证与修改情况。

项目决策见[治理规则](GOVERNANCE.md)，敏感问题见[安全报告](SECURITY.md)。
