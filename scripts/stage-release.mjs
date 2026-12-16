import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { targetInfo } from './platform.mjs';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const { platform, label } = targetInfo();
const mac = platform === 'darwin';
const lean = process.argv.includes('--lean');
const directory = '.release';
mkdirSync(directory, { recursive: true });

if (lean) {
  const sourceFile = mac
    ? 'target/release/bundle/macos/Capsio.app.tar.gz'
    : (() => {
        const dir = 'target/release/bundle/nsis';
        const files = readdirSync(dir).filter(
          (file) => file.endsWith('.exe') && file.includes(version),
        );
        if (files.length !== 1)
          throw new Error(
            `Expected one ${version} ${label} lean installer, found ${files.length}.`,
          );
        return join(dir, files[0]);
      })();
  const updateName = mac
    ? `Capsio_${version}_${label}_update.app.tar.gz`
    : `Capsio_${version}_${label}_update.exe`;
  cpSync(sourceFile, join(directory, updateName));
  if (!existsSync(`${sourceFile}.sig`)) {
    throw new Error(`Missing updater signature: ${sourceFile}.sig`);
  }
  cpSync(`${sourceFile}.sig`, join(directory, `${updateName}.sig`));
  const digest = createHash('sha256')
    .update(readFileSync(join(directory, updateName)))
    .digest('hex');
  writeFileSync(join(directory, `SHA256SUMS_${label}_update.txt`), `${digest}  ${updateName}\n`);
  console.log(
    `Lean update package staged: ${updateName} (${(statSync(join(directory, updateName)).size / 1024 / 1024).toFixed(1)} MB)`,
  );
  process.exit(0);
}

const source = mac ? 'target/release/bundle/dmg' : 'target/release/bundle/nsis';
const extension = mac ? '.dmg' : '.exe';
const installers = readdirSync(source).filter(
  (file) => file.endsWith(extension) && file.includes(version),
);
if (installers.length !== 1)
  throw new Error(`Expected one ${version} ${label} installer, found ${installers.length}.`);
const name = `Capsio_${version}_${label}${mac ? '' : '_setup'}${extension}`;
cpSync(join(source, installers[0]), join(directory, name));
const digest = createHash('sha256')
  .update(readFileSync(join(directory, name)))
  .digest('hex');
writeFileSync(join(directory, `SHA256SUMS_${label}.txt`), `${digest}  ${name}\n`);
// The update package and its signature, when built by scripts/build-release.mjs:
// on Windows the installer itself, on macOS the app as a .tar.gz.
const update = mac
  ? {
      file: 'target/release/bundle/macos/Capsio.app.tar.gz',
      name: `Capsio_${version}_${label}.app.tar.gz`,
    }
  : { file: join(source, installers[0]), name };
// The .app.tar.gz has no version in its name: only take one from this build.
const fresh = (file) =>
  Math.abs(statSync(file).mtimeMs - statSync(join(source, installers[0])).mtimeMs) < 30 * 60_000;
if (existsSync(`${update.file}.sig`) && fresh(`${update.file}.sig`)) {
  if (mac) cpSync(update.file, join(directory, update.name));
  cpSync(`${update.file}.sig`, join(directory, `${update.name}.sig`));
  console.log(`Update package staged: ${update.name}`);
} else
  console.log(
    'No update signature: build with scripts/build-release.mjs to offer it as an update.',
  );
cpSync(
  'src-tauri/release-resources/licenses/THIRD_PARTY_LICENSES.txt',
  join(directory, `THIRD_PARTY_LICENSES_${label}.txt`),
);
const signed = process.env.MACOS_SIGNING === 'developer-id';
const ci = process.env.GITHUB_ACTIONS === 'true';
const notes = mac
  ? `## macOS Apple Silicon 预览版\n\n` +
    `- 下载 **${name}**。仅支持 Apple Silicon（M 系列），最低 macOS 14；不包含 Intel 版本。\n` +
    `- 打开 DMG，将 Capsio 拖到 Applications。Python 与 Git 按需自行安装。\n` +
    (signed
      ? '- 已使用 Developer ID 签名并完成 Apple 公证。\n'
      : '- 本次为 ad-hoc 签名、未经过 Apple 公证的预发布包。macOS 可能阻止首次打开；确认下载来源后，可在系统设置 → 隐私与安全性中使用系统提供的“仍要打开”。无需关闭 Gatekeeper。\n') +
    `- 数据默认保存在 ~/Library/Application Support/Capsio/CapsioData；应用内可迁移数据位置。更新前备份此目录和外部关联目录。\n` +
    (ci
      ? '- 已在 GitHub 原生 ARM Mac runner 执行前端/Rust 检查、浏览器历史与 IPC 隔离验证、DMG 挂载、Agent 执行、覆盖安装数据保留及 LaunchServices 启动检查。'
      : '- 由维护者在 Apple Silicon Mac 上本地构建，检查了 DMG 完整性、app 与 Agent 的 arm64 架构和签名、Agent 能否运行；没有在 GitHub 原生 runner 上做启动和覆盖安装数据保留验证。') +
    '最低系统版本、真实网站登录/下载及完整科研操作仍需更多真实设备反馈；这不是完整人工验收。\n' +
    `- 工作区中 Cmd+Q 先经过保存保护并返回 Projects，再次退出即可关闭应用。\n` +
    `- Mac 使用 WKWebView；HTTP 状态错误提示与 Windows 尚不完全一致，网站兼容性取决于系统 WebKit。\n`
  : `# Capsio ${version}\n\nWindows x64 与 macOS Apple Silicon 预发布版本：本地 PDF、论文笔记、Python 终端、Git、实验和可配置 AI。\n\n` +
    `> macOS 安装包在 Mac 上单独构建和检查，完成后补充到本页。\n\n` +
    `## Windows x64\n\n- 下载 **${name}**，运行安装。缺少 WebView2 时安装器需要联网；Python 与 Git 按需自行安装。\n` +
    `- Windows 安装包未签名，可能提示未知发布者。SHA256SUMS.txt 验证下载完整性，不替代发布者签名。\n` +
    `- 更新前备份 CapsioData 及外部关联目录。Windows CI 检查前端/Rust，并验证隔离安装、重复安装与卸载后数据保留。\n\n` +
    `## 共同说明\n\n- 包含固定版本 Agent 和各平台第三方许可清单。\n` +
    `- 协作：用手机号登录后，同一账号的多台设备可以同步云端项目（文献、笔记、代码文件和运行记录），所有者可以邀请成员。默认连接官方协作服务，也可以在登录页填写自托管地址。冲突对比、历史版本和自动更新尚未开放。\n` +
    `- 模型密钥保存在本机未加密凭据文件中，请勿分享整个数据目录；手动终端与实验按本机用户权限执行，AI 正式运行沿用引擎沙箱。\n` +
    `- 每个版本的变化和验收结果见仓库的 docs/更新记录。\n`;
writeFileSync(join(directory, `RELEASE_NOTES_${label}.md`), `${notes}\n`);
console.log(`Release files staged: ${name}`);
