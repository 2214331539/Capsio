# Capsio 论文采集助手隐私声明 (Privacy Policy)

最后更新：2026-12-03

**Capsio 论文采集助手（Capsio Browser Connector）** 是一款完全在本地运行的开源浏览器扩展，用于将用户主动选择的学术论文 PDF 与文献元数据导入本机安装的 Capsio 桌面应用。

## 1. 数据收集与使用

- **零云端上传**：本扩展不连接任何 Capsio 云端服务器，也不包含任何第三方统计、追踪脚本或广告 SDK。
- **仅在用户主动操作时工作**：扩展仅在用户点击工具栏图标或使用右键菜单导入论文时，读取当前标签页的公开文献元数据（标题、作者、年份、DOI、arXiv ID、PDF 链接）及对应的 PDF 文件内容。
- **导入目标在本机**：扩展将您选中的论文 PDF、文献元数据和论文来源网址通过本机回环地址 `http://127.0.0.1:23128` 发送到 Capsio 桌面端。扩展不会把这些内容上传到 Capsio 云端。
- **访问论文来源网站**：为获取您选中的 PDF，扩展会向对应出版商、预印本或机构代理网站发出请求，并可能携带该网站现有的浏览器会话 Cookie。扩展不读取或导出您的密码，不把 Cookie 转交给 Capsio 桌面端。
- **网页内容与来源网址**：扩展只处理您主动选中的论文页面，不记录完整浏览历史。Firefox 包将上述用途申报为 `websiteContent` 和 `browsingActivity` 数据传输，因为本机桌面应用也在浏览器之外。
- **桌面应用的后续处理**：导入后的同步、AI 或全文翻译由 Capsio 桌面应用及其设置控制，可能连接您配置的远程服务。扩展本身不控制这些后续处理，不应将本声明理解为桌面应用永不联网或永不发送论文内容。

## 2. 权限说明

- `activeTab` & `scripting`：仅在您点击扩展图标或右键菜单时，识别当前网页上的论文标题、作者与 PDF 链接（不向普通网页常驻注入脚本）。
- `contextMenus`：在网页和链接的右键菜单中提供「导入论文到 Capsio」快捷入口。
- `storage`：仅在浏览器本地保存目标项目、目标文件夹、本机连接端口、「导入后打开」偏好及最近一次导入结果；不使用浏览器同步存储。
- `host_permissions` (`http://127.0.0.1:23128/*`, `https://*/*`, `http://*/*`)：
  - 访问 `127.0.0.1:23128` 以与本机 Capsio 桌面端通信；
  - 访问学术出版商与校园网代理域名，以携带您当前浏览器的机构订阅登录态直接获取目标论文 PDF，避免手动下载再拖入。

## 3. 联系方式

如对隐私政策有疑问，请通过 Capsio 项目仓库提交 Issue 联系维护团队。

## 4. English privacy notice

Capsio Browser Connector imports user-selected academic PDFs and bibliographic metadata into the locally installed Capsio desktop application.

- The extension reads paper metadata, PDF links and the source URL when you explicitly open the extension or invoke its context menu. It does not monitor your complete browsing history.
- To retrieve a selected PDF, it contacts the publisher, preprint server or institutional proxy. Requests may include that site's existing browser session cookies. The extension does not extract passwords or forward cookies to Capsio Desktop.
- Selected PDF bytes, metadata and source URLs are sent to the local desktop connector at `http://127.0.0.1:23128`. The extension has no Capsio cloud upload endpoint, advertising SDK or analytics service.
- Firefox declares `websiteContent` and `browsingActivity` as required data permissions because transferring selected paper content and its source URL to a local desktop application is processing outside the browser.
- Browser local storage retains destination preferences, the connector port, the open-after-import option and the most recent import result. Uninstalling the extension removes its browser-managed storage; files already imported into Capsio Desktop remain under your control.
- Subsequent desktop synchronization, AI and paper translation follow the desktop application's settings and policies and may use remote services. This extension policy does not claim that the separate desktop application never sends paper content remotely.
- The extension does not sell data or use it for advertising, unrelated purposes or credit decisions.

For questions, contact the maintainers at <https://github.com/2214331539/Capsio/issues>.
