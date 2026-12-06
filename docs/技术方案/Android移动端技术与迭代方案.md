# Capsio Android 移动端技术与迭代方案

状态：已确认方向并启动实施（2026-12-04）  
适用范围：Capsio Android 客户端（手机、折叠屏、Android 平板），与 PC 端（Windows / macOS）通过 `capsio.cloud` 双向同步。

---

## 1. 产品目标与已确认决策

移动端定位为 **「随身科研伴侣」**，与 PC 桌面端共享同一视觉语言与同一套云端项目数据，聚焦移动高频阅读、轻编辑、伴读问答与随时采集，不将桌面重型工具链（Python/Conda、终端 PTY、LaTeX 编译、Codex CLI、本地 BabelDOC Python 翻译器）强行塞入手机。

| 决策项 | 最终方案 |
| --- | --- |
| **未翻译论文处理** | 优先直接展示 PC 端已同步到云端的译文 PDF（`.scientify/translations/<fingerprint>.pdf`）；若论文尚未由 PC 翻译，提示「等待 PC 端自动全文翻译」，并在手机端提供轻量的**即时划词翻译**与 AI 伴读。 |
| **Android 分发方式** | 优先在官网 / GitHub Release 提供签名 **Release APK** 直接下载，并在 App 内提供版本更新检查；后续视需要扩展 Google Play AAB。 |
| **本机工具链基线** | `ANDROID_HOME=D:\Android`（NDK `27.1.12297006` LTS、Build-Tools `35/36`、Platform `android-34/36`）、`JAVA_HOME=D:\Java\`（OpenJDK 21 LTS）、Rust Android 交叉编译目标 `aarch64-linux-android` / `armv7-linux-androideabi` / `x86_64-linux-android` 已就绪。 |

---

## 2. 总体架构与可维护性边界

核心设计原则：**共享协议、状态与设计 Token；严格隔离桌面壳与移动壳，做到修改移动不伤桌面、升级协议双端一致。**

```mermaid
flowchart TB
    subgraph Shared["共享核心（单仓库统一演进）"]
        Core["crates/capsio-core\n工作区、文献索引、参考元数据、路径安全"]
        Sync["crates/capsio-sync\n账号认证、Token 续期、增量元数据同步、OSS 按需下载与 LRU 缓存、离线写入队列"]
        WebShared["src/styles/tokens.css · src/i18n · src/reader\n三套主题配色、PDF 锚点高亮、KaTeX、类型定义"]
    end

    subgraph Desktop["PC 桌面端（零回归）"]
        DeskRust["src-tauri\n桌面命令、PTY、Agent、Tectonic、BabelDOC、本地插件桥"]
        DeskWeb["index.html → src/main.tsx\n三栏多标签桌面工作台"]
    end

    subgraph Mobile["Android 移动端（独立轻壳）"]
        MobRust["apps/android/src-tauri\nTauri 2 Android 入口、轻量移动命令、Android Intent 分享接收"]
        MobWeb["mobile.html → src/mobile/main.tsx\n底部 Tab / 图标细栏 / 平板双栏响应式移动壳"]
    end

    Cloud["capsio.cloud\nPostgreSQL sync_entities + OSS 签名直传 + 官方模型网关"]

    Core & Sync --> DeskRust & MobRust
    WebShared --> DeskWeb & MobWeb
    DeskRust & MobRust <--> Cloud
```

### 关键隔离边界（保障长期可维护性）

1. **Cargo 工程隔离**：
   - 根 `Cargo.toml` 包含 `crates/capsio-core`、`crates/capsio-sync`、`src-tauri`，显式 `exclude = ["apps/android/src-tauri"]`。
   - PC CI（`cargo clippy --workspace --all-targets --locked`）不受 Android JNI/Gradle 影响；Android 壳只链接 `capsio-core`、`capsio-sync` 与 `tauri`，APK 体积轻量且编译快。
2. **前端入口与打包隔离**：
   - PC 继续使用 `vite.config.ts`（`index.html` → `dist/`），构建产物字节级不变；
   - Android 使用独立 `vite.mobile.config.ts`（`mobile.html` → `dist-mobile/`），复用 `public/pdfjs/` 离线 PDF 引擎，不把桌面端重型编辑器（CodeMirror / xterm / 桌面菜单）打包进移动包。
3. **ESLint 分层契约一致**：
   - 所有移动端 Tauri IPC 调用集中封装在 `src/platform/mobile.ts`（遵守「仅 `src/platform/` 可调用 `@tauri-apps/*`」铁律）；
   - `src/mobile/` 仅单向依赖 `domain/`、`i18n/`、`platform/`、`styles/`、`components/`、`reader/`，绝不反向侵入桌面端 `src/features/` 或 `src/app/`。

---

## 3. 同步架构：元数据全量 + 大文件按需缓存（On-Demand Sync）

现有云同步服务（`server/src/sync.mjs`）已将实体元数据（`sync_entities`）与二进制文件（OSS `blobs`）分离。移动端在此协议上只做**向后兼容的轻增强**：

1. **服务端按域过滤（向后兼容）**：
   - `GET /v1/projects/:id/entities?since=&limit=&domains=project,doc,library,record,experiment,run`
   - 不传 `domains` 时返回全量域（PC 行为不变）；移动端只拉取关心的域，完全跳过庞大的 `code` / `writing` / `ai` 代码仓库文件变更流。
2. **本地 SQLite 元数据索引 + 按需 Blob 下载**：
   - 每次同步把各项目的实体索引写入本地 `mobile-sync.sqlite`：所有论文列表、文件夹结构、阅读进度、高亮批注（`.scientify/papers/*.json`）、论文笔记（`*.notes.md`）与项目文档（`doc/*.json`）秒级就绪。
   - **PDF 原文 & PC 译文 PDF** 默认不自动全量下载，仅在用户点开论文或点击「离线缓存」时从 OSS 签名地址流式拉取，并按 **LRU 策略**（默认上限 1 GiB，可在设置中调整与一键清理）管理本地磁盘空间。
3. **移动端编辑与离线冲突保护**：
   - 论文高亮批注（`.scientify/papers/<fingerprint>.json`）、论文笔记（`*.notes.md`）与项目文档（`doc/*.json`）修改后先落本地缓存，并携带原 `baseRevision` 推送到 `POST /v1/projects/:id/entities`；
   - 若断网则暂存本地 Outbox，恢复网络自动重推；若远端已有新版本（冲突），按 PC 相同语义拉取合并（文档块级合并、高亮按 `id` 并集合并、笔记保留冲突副本），绝不静默丢改动。

---

## 4. UI 风格与多尺寸响应式布局规范

100% 继承 `src/styles/tokens.css` 的三套配色（**Graphite 石墨 / Paper 纸 / Night 夜** + 跟随系统）、字号层级、细边框与克制留白；触控目标严格不低于 `44×44px`，全面适配刘海屏与底部手势条（`env(safe-area-inset-*)`）。

| 视口断点 | 典型设备 | 导航壳层 | PDF 阅读体验 |
| --- | --- | --- | --- |
| **Compact (`< 640px`)** | 手机竖屏 | 顶部极简栏 + 底部 4 Tab（文献 / 文档 / AI / 我的） | 全屏沉浸（单击显隐浮层）、顶部 `[原文 \| 译文]` 同步切换胶囊、左侧目录抽屉、底部半屏 **Bottom Sheet** 承接笔记与 AI 伴读 |
| **Medium (`640px – 1023px`)** | 折叠屏展开 / 8 寸小平板 / 手机横屏 | 左侧 **64px 图标细栏（Icon Rail）** + 右侧主区 | 宽屏阅读 + 可侧滑展开的目录/笔记/AI 抽屉 |
| **Expanded (`≥ 1024px`)** | Android 大平板横屏 | 左侧可折叠导航栏 + 双栏工作区 | **原文 + 译文左右并排同步滚动**，近乎对齐 PC 端体验 |

---

## 5. 分阶段迭代路线

### Phase 0 — 架构解耦与 Android 基座（已完成）
- [x] 核验本机 Android SDK / NDK 27 / JDK 21 / Rust Android 目标
- [x] 服务端 `pullEntities` 增加可选 `?domains=` 过滤与单元测试
- [x] `capsio-core` 补齐 Android 条件编译（`trash` 非 Android 门控）
- [x] 新建共享同步与缓存引擎 `crates/capsio-sync`（认证、Token 续期、项目列表、按域增量拉取、本地 SQLite 实体索引、按需 OSS 下载、LRU 缓存管理、单文件推送上传）及单元测试
- [x] 搭建独立 Android Tauri 2 壳工程 `apps/android/src-tauri` 与前端独立构建配置 `vite.mobile.config.ts`

### Phase 1 — MVP：随身读论文与云同步闭环（已完成）
- [x] 移动端账号登录（验证码 / 密码 / 退出 / 自动续期，对齐 PC 体验）
- [x] 三断点响应式移动壳（底部 Tab / 64px 细栏 / 大屏侧栏 + 石墨/纸/夜主题切换）
- [x] 文献页：项目切换、文件夹筛选、即时搜索、论文卡片（译文状态徽章、离线缓存状态、文件大小、一键离线缓存/清理）
- [x] 沉浸式移动端 PDF 阅读器：虚拟滚动（可视页 ±1、限 DPR 防 OOM）、双指缩放/按钮缩放、单击显隐工具条、目录抽屉、护眼色调、**原文/译文同步切换**（平板自动双栏对照）
- [x] 论文笔记查看/编辑 & 高亮记录同步 + 文档列表与阅读/轻编辑 + AI 伴读半屏面板（复用官方模型网关）
- [x] 验证：真机可安装的 Android Debug APK 构建 + 全量 PC/Server/Frontend 回归测试

### Phase 2 — 移动采集与深度交互（已完成）
- [x] Android 系统 `ACTION_SEND` / `ACTION_VIEW` 分享接收（`apps/android/native/` 模板自动注入，支持从浏览器/微信分享 PDF 或 arXiv/OpenReview/ACL/网页链接一键入库并同步到 PC 自动翻译，同时在文献页支持手动链接导入）
- [x] PDF 可选文本层与长按划词底栏（PC/Zotero 兼容 5 色高亮与跨译文锚点同步 + 移动端轻量划词快译 + 划词直问 AI + 双指捏合缩放 + 笔记/高亮双标签抽屉）
- [x] 离线 Outbox 自动重试队列（断网自动本地暂存、联网 `online` 自动重推、高亮自动按 ID 合并、笔记/文档冲突解决双栏预览与「保留双方副本 / 本机覆盖 / 采用云端」交互）

### Phase 3 — 科研伴侣生态与分发（已完成）
- [x] 每日推荐流同步浏览与收藏入库（接入 `capsio.cloud/v1/openalex/works` 代理与公共兜底、基于项目元数据/文献库自动推导主题关键词、本地 SQLite 日缓存、1 键收藏入库同步 PC 自动翻译与 AI 速读）
- [x] 实验状态只读看板（消费 `experiment` / `run` 同步实体，统计总览、按实验/状态筛选、展示模型/数据集/Git 分支提交与多指标卡片）
- [x] 整文件夹离线打包缓存（文献页支持整文件夹/整项目一键固定离线与取消固定）与 Wi-Fi 预缓存（支持仅 Wi-Fi 自动预缓存开关 + 手动预缓存最近论文）
- [x] 正式签名 Release APK 自动构建脚本（`apps/android/native/build.gradle.kts` + `pnpm android:keygen` + `pnpm android:build`，支持 `keystore.properties` / 环境变量、`apksigner verify` 验签、自动输出 `.sha256` 与 `android-latest.json`）与应用内新版本检测更新提示（同时检查 `android-latest.json` 与 `/v1/client-policy`）
