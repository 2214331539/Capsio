# Capsio 论文采集助手 (Capsio Browser Connector)

一键将浏览器中检索到的学术论文 PDF 与文献元数据（标题、作者、年份、会议/期刊、DOI、arXiv ID、摘要）直接导入本机 **Capsio 桌面端**的指定项目与子文件夹，无需手动下载再拖入页面；导入后 Capsio 会自动刷新文献库并启动后台全文翻译。

公开隐私政策：[中文及 English](https://gist.github.com/2214331539/8a6095812ea9071ffb1e5d111b46a1a1)。提交商店时使用此公开页面 URL；本地声明源文件为 [PRIVACY.md](PRIVACY.md)。Firefox 包要求桌面 Firefox 140 或以上；插件需要带本地连接器的 Capsio 桌面应用配合使用。

## 支持的网站与场景

- **直接打开的 PDF 标签页**（任意 `.pdf` 网址）
- **arXiv / ar5iv / alphaXiv**（摘要页 `/abs/`、HTML 页与 PDF 页）
- **Hugging Face Daily Papers**（`huggingface.co/papers/...` 自动映射 arXiv PDF）
- **Google Scholar 搜索结果页**（自动识别整页所有带 PDF 链接的论文，支持勾选**批量导入**）
- **OpenReview**（`/forum?id=...` 直接拉取对应 PDF 与会议信息）
- **主流出版商与会议**：IEEE Xplore（自动解包 stamp iframe 并携带校园网登录态）、ACM Digital Library、Nature、SpringerLink、ScienceDirect、ACL Anthology、PMLR、NeurIPS、CVF、bioRxiv / medRxiv、PubMed Central、Semantic Scholar，以及所有支持 Highwire Press (`citation_pdf_url`) 的学术站点
- **右键任意论文/PDF 链接**：右键选择「导入此论文链接到 Capsio」即可直传

## 方式一：本地开发/立即体验（免商店审核，1 分钟安装）

1. 先打包准备图标（或直接使用仓库已生成的图标）：
   ```bash
   node scripts/package-connector.mjs
   ```
2. **Microsoft Edge**：
   - 地址栏打开 `edge://extensions`
   - 打开左侧「开发人员模式」
   - 点击「加载解压缩的扩展」，选择本仓库下的 `extensions/browser-connector` 目录
3. **Google Chrome / Arc / Brave**：
   - 地址栏打开 `chrome://extensions`
   - 打开右上角「开发者模式」
   - 点击「加载已解压的扩展程序」，选择 `extensions/browser-connector` 目录
4. 打开 **Capsio 桌面端**，确保目标项目已配置文献库文件夹，然后点击浏览器工具栏上的 Capsio 图标即可导入论文。

## 方式二：对外正式发布到浏览器扩展商店

运行打包脚本会一次性生成两个经过校验的商店提交包（位于 `.release/` 目录）：

```bash
node scripts/package-connector.mjs
```

输出产物：
- `.release/Capsio_Browser_Connector_v0.1.0_chrome_edge.zip` — 适用于 **Microsoft Edge Add-ons** 与 **Chrome Web Store**
- `.release/Capsio_Browser_Connector_v0.1.0_firefox.zip` — 适用于 **Firefox Add-ons (AMO)**（已自动适配 Gecko `background.scripts` 与 `browser_specific_settings`）

### 推荐上线渠道（按国内用户可达性排序）

1. **Microsoft Edge 加载项商店（强烈推荐，免费、国内直连无需科学上网）**
   - 入口：https://partner.microsoft.com/dashboard/microsoftedge
   - 注册费：**免费**
   - 上传 `Capsio_Browser_Connector_v0.1.0_chrome_edge.zip`，附上 `PRIVACY.md` 内容与 1~2 张使用截图，通常 1~3 个工作日通过审核。
2. **Chrome 网上应用店（Chrome Web Store）**
   - 入口：https://chrome.google.com/webstore/devconsole
   - 注册费：一次性 \$5 美元开发者账号费用
   - 上传同一份 `Capsio_Browser_Connector_v0.1.0_chrome_edge.zip`，填写权限说明（可参考 `PRIVACY.md`），审核通常 1~3 天。
3. **Firefox 附加组件商店（AMO）**
   - 入口：https://addons.mozilla.org/developers/
   - 注册费：**免费**
   - 上传 `Capsio_Browser_Connector_v0.1.0_firefox.zip`。
4. **官网 / Release 直接分发压缩包**
   - 可将 `.zip` 随 Capsio 安装包一并放在官网/GitHub Release，供无法访问 Chrome 商店的用户解压加载。

## 本地桥接协议说明（Capsio 桌面端）

Capsio 桌面端启动时会在 `127.0.0.1:23128` 监听轻量级本地 HTTP 服务（仅限本机回环与浏览器扩展来源，拒绝普通网页跨站访问与 DNS Rebinding）：

- `GET /v1/ping` — 健康检查与版本号
- `GET /v1/projects` — 获取可写入的未归档项目及其文献子文件夹列表
- `POST /v1/import` — 支持 `Content-Type: application/pdf`（元数据通过 Base64 编码的 `X-Capsio-Meta` 请求头传递）或 `Content-Type: application/json`（`pdfBase64` / `pdfUrl` 兜底下载）
