# Firefox 论文采集助手上架说明

## 准备

- 后台：<https://addons.mozilla.org/developers/>。可用 Edge 或 Chrome 打开，无须为了提交商店安装 Firefox；真实兼容性验收仍需 Firefox。
- 最新提交包：[Capsio_Browser_Connector_v0.1.0_firefox.zip](../../.release/Capsio_Browser_Connector_v0.1.0_firefox.zip)。上传 ZIP 本身，不用解压，不使用 chrome_edge 包。
- 图标：[icon-128.png](../../extensions/browser-connector/icons/icon-128.png)。
- 隐私政策：<https://gist.github.com/2214331539/8a6095812ea9071ffb1e5d111b46a1a1>。
- Firefox 包已声明 websiteContent、browsingActivity 数据权限，最低桌面版本为 140。
- 送审前需要有包含本地连接器的 Capsio 桌面版本可供审核员下载测试，不能使用连接器功能加入前的旧安装包。

## 操作顺序

1. 点击“发布或管理扩展”，自行登录或注册 Mozilla 账号，按页面要求完成邮箱验证；若出现开发者协议，阅读后自行确认。
2. 在开发者中心选择“提交新附加组件 / Submit a New Add-on”。
3. 分发方式选“在此网站上 / On this site”，以便在 AMO 商店公开展示；不选仅自行分发。
4. 上传上述 firefox ZIP，等待服务端校验。错误必须修复后重传；警告也应逐项检查，不能把本地测试通过等同于 AMO 校验通过。
5. 兼容平台选桌面 Firefox，暂不选 Android；产品需要 Windows 或 macOS 的 Capsio 桌面端配合。
6. 包内 JavaScript 为可读源码，没有压缩混淆；但打包脚本会生成 Firefox manifest 并提取图标。0.1.0 已额外提供审查源码包，其中包含原始文件、打包脚本、图标来源、固定 JSZip 版本及 BUILD_INSTRUCTIONS.md；不包含凭据、用户数据或 node_modules。后续发版应同步准备对应版本的源码包并核对生成内容。
7. 填写以下商店信息，上传图标及真实使用截图。隐私政策如果是 URL 字段，填写公开链接；若要求政策正文，粘贴该链接中完整的中英文声明。
8. 在 Notes for Reviewers 填写[隐私申报文档中的测试步骤](浏览器插件商店隐私申报.md#审核测试说明建议)，并补充包含连接器的桌面版本下载地址。
9. 核对平台、声明、政策、功能介绍与实际代码一致后点击 Submit Version，以后台状态及邮件确认是否提交成功；提交不等于所有后续审核均完成。

## 可直接使用的商店信息

- 名称：Capsio 论文采集助手
- 简介：将网页上的学术论文 PDF 与文献元数据导入本机 Capsio 桌面文献库，支持项目选择、子文件夹和批量采集。
- 分类：优先选择 Download Management（下载管理）和 Search Tools（搜索工具）等最匹配的桌面分类，最多两项，以实际后台选项为准。
- 官网：<https://capsio.cloud>
- 支持网站：<https://github.com/2214331539/Capsio/issues>
- 许可证：Apache License 2.0，与项目根目录 LICENSE 一致。

### 详细介绍

Capsio 论文采集助手把浏览器中选中的学术论文 PDF 和文献元数据导入本机运行的 Capsio 桌面应用。

支持 arXiv、OpenReview、Hugging Face Papers、Google Scholar 搜索结果以及支持的出版商论文页面，也可识别直接 PDF 链接。Google Scholar 页面可勾选多篇论文批量导入；右键论文链接或手动粘贴链接也可以开始采集。

导入时可选择 Capsio 项目和文献子文件夹，编辑单篇论文的文件名，并选择导入后打开论文。可用元数据包括标题、作者、年份、会议或期刊、DOI、arXiv ID 和摘要，具体取决于来源页面。

使用前须安装并运行包含浏览器连接器的 Capsio 桌面版本，为目标项目配置文献库文件夹。扩展界面目前为简体中文。

扩展只在用户主动使用弹窗或右键菜单时采集论文，不监控完整浏览历史。它可能使用来源网站现有浏览器会话下载用户有权访问的 PDF，不绕过付费墙、订阅限制或访问控制。

选中的 PDF、元数据和来源网址发送到本机桌面连接器。扩展不含广告或分析 SDK，不向 Capsio 云端上传论文。导入后桌面应用的同步、AI 和翻译由桌面应用设置及政策控制，可能使用远程服务。

## 官方流程

[Mozilla 上架流程](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/)
