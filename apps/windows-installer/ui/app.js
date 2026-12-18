const invoke = window.__TAURI__?.core?.invoke;
const listen = window.__TAURI__?.event?.listen;

const appEl = document.getElementById('app');
const topMeta = document.getElementById('top-meta');
const modePill = document.getElementById('mode-pill');
const headline = document.getElementById('headline');
const subline = document.getElementById('subline');
const actionZone = document.getElementById('action-zone');
const progressZone = document.getElementById('progress-zone');
const errorZone = document.getElementById('error-zone');
const errorMsg = document.getElementById('error-msg');
const btnPrimary = document.getElementById('btn-primary');
const ctaLabel = document.getElementById('cta-label');
const ctaArrow = document.getElementById('cta-arrow');
const btnSecondary = document.getElementById('btn-secondary');
const pathBar = document.getElementById('path-bar');
const pathDisplay = document.getElementById('path-display');
const uninstallNote = document.getElementById('uninstall-note');
const btnOptions = document.getElementById('btn-options');
const btnMin = document.getElementById('btn-min');
const btnClose = document.getElementById('btn-close');
const btnRetry = document.getElementById('btn-retry');
const btnErrorClose = document.getElementById('btn-error-close');

const progressArc = document.getElementById('progress-arc');
const progressBead = document.getElementById('progress-bead');
const linearFill = document.getElementById('linear-fill');
const telemetryPath = document.getElementById('telemetry-path');
const telemetrySpeed = document.getElementById('telemetry-speed');
const stagesEl = document.getElementById('stages');

const drawer = document.getElementById('drawer');
const drawerBackdrop = document.getElementById('drawer-backdrop');
const btnDrawerDone = document.getElementById('btn-drawer-done');
const inputDir = document.getElementById('input-dir');
const btnBrowse = document.getElementById('btn-browse');
const drawerSpace = document.getElementById('drawer-space');
const diskMeter = document.getElementById('disk-meter');
const diskBarFill = document.getElementById('disk-bar-fill');
const diskHint = document.getElementById('disk-hint');
const optDesktop = document.getElementById('opt-desktop');
const optStartMenu = document.getElementById('opt-startmenu');
const optLaunch = document.getElementById('opt-launch');

const ARC_RADIUS = 65;
const ARC_CIRCUMFERENCE = 2 * Math.PI * ARC_RADIUS;

let info = {
  mode: 'install',
  version: '0.6.0-alpha.9',
  existingVersion: null,
  installDir: 'D:\\AACapsio\\Capsio',
  payloadBytes: 520 * 1024 * 1024,
  requiredBytes: 1750 * 1024 * 1024,
  freeBytes: 218 * 1024 * 1024 * 1024,
  hasUserData: false,
};
let currentState = 'ready'; // 'ready' | 'installing' | 'done' | 'error'

let dialTickNodes = [];

// 1. Render 60 engraved Leica-style precision radial ticks on the outer dial
function buildDialTicks() {
  const group = document.getElementById('dial-ticks');
  if (!group) return;
  const ns = 'http://www.w3.org/2000/svg';
  const cx = 84;
  const cy = 84;
  dialTickNodes = [];
  for (let i = 0; i < 60; i++) {
    const deg = i * 6;
    const rad = ((deg - 90) * Math.PI) / 180;
    const major = i % 5 === 0;
    const cardinal = i % 15 === 0;
    const rOuter = 78;
    const rInner = cardinal ? 71.2 : major ? 72.8 : 75;
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', (cx + rInner * Math.cos(rad)).toFixed(2));
    line.setAttribute('y1', (cy + rInner * Math.sin(rad)).toFixed(2));
    line.setAttribute('x2', (cx + rOuter * Math.cos(rad)).toFixed(2));
    line.setAttribute('y2', (cy + rOuter * Math.sin(rad)).toFixed(2));
    line.setAttribute(
      'stroke',
      cardinal
        ? 'rgba(255,248,236,0.46)'
        : major
          ? 'rgba(255,248,236,0.28)'
          : 'rgba(255,248,236,0.13)',
    );
    line.setAttribute('stroke-width', cardinal ? '1.3' : major ? '1.1' : '0.85');
    line.setAttribute('stroke-linecap', 'round');
    if (major) line.classList.add('is-major');
    if (cardinal) line.classList.add('is-cardinal');
    group.appendChild(line);
    dialTickNodes.push(line);
  }
}

// 2. Smooth cursor-responsive warm studio lighting
let targetX = 50;
let targetY = 34;
let curX = 50;
let curY = 34;
appEl.addEventListener('pointermove', (ev) => {
  const rect = appEl.getBoundingClientRect();
  targetX = ((ev.clientX - rect.left) / rect.width) * 100;
  targetY = ((ev.clientY - rect.top) / rect.height) * 100;
});
function animateLight() {
  curX += (targetX - curX) * 0.08;
  curY += (targetY - curY) * 0.08;
  appEl.style.setProperty('--mx', `${curX.toFixed(1)}%`);
  appEl.style.setProperty('--my', `${curY.toFixed(1)}%`);
  requestAnimationFrame(animateLight);
}

// Subtle dial engagement when hovering primary CTA
btnPrimary.addEventListener('mouseenter', () => appEl.classList.add('is-cta-hover'));
btnPrimary.addEventListener('mouseleave', () => appEl.classList.remove('is-cta-hover'));

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return gb >= 10 ? `${gb.toFixed(1)} GB` : `${gb.toFixed(2)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function setArcProgress(percent) {
  const clamped = Math.max(0, Math.min(100, percent));
  const offset = ARC_CIRCUMFERENCE * (1 - clamped / 100);
  progressArc.style.strokeDasharray = `${ARC_CIRCUMFERENCE.toFixed(2)}`;
  progressArc.style.strokeDashoffset = `${offset.toFixed(2)}`;

  const angleRad = ((clamped * 3.6 - 90) * Math.PI) / 180;
  const bx = 84 + ARC_RADIUS * Math.cos(angleRad);
  const by = 84 + ARC_RADIUS * Math.sin(angleRad);
  progressBead.setAttribute('cx', bx.toFixed(2));
  progressBead.setAttribute('cy', by.toFixed(2));
  linearFill.style.width = `${clamped.toFixed(1)}%`;

  // Illuminate engraved precision ticks clockwise along the active progress arc
  const litTicks = Math.round((clamped / 100) * dialTickNodes.length);
  for (let i = 0; i < dialTickNodes.length; i++) {
    dialTickNodes[i].classList.toggle('is-lit', clamped > 0 && i < litTicks);
  }
}

function updateStages(activeIndex, isDone = false) {
  const nodes = stagesEl.querySelectorAll('.stage-step');
  nodes.forEach((node) => {
    const idx = Number(node.dataset.step);
    node.classList.toggle('is-done', isDone || idx < activeIndex);
    node.classList.toggle('is-active', !isDone && idx === activeIndex);
  });
}

function updateDiskDisplay() {
  const req = info.requiredBytes || 0;
  const free = info.freeBytes || 0;
  const pkg = info.payloadBytes || 0;
  const low = req > 0 && free > 0 && free < req + 64 * 1024 * 1024;
  drawerSpace.textContent =
    pkg > 0 ? `安装包 ${formatSize(pkg)} · 展开需 ${formatSize(req)}` : `需 ${formatSize(req)}`;
  diskMeter.classList.toggle('is-low', low);
  const ratio = free > 0 ? Math.min(100, Math.max(18, (req / free) * 100)) : 20;
  diskBarFill.style.width = `${ratio.toFixed(0)}%`;
  diskHint.textContent = low
    ? `目标磁盘空间不足（可用 ${formatSize(free)}，需 ${formatSize(req)}）`
    : free > 0
      ? `目标磁盘可用 ${formatSize(free)}${info.hasUserData ? ' · 检测到已有研究数据，升级自动保留' : ''}`
      : '请选择有效的本地安装目录';
  btnPrimary.disabled = low && info.mode !== 'uninstall';
}

function renderReady() {
  currentState = 'ready';
  appEl.dataset.state = 'ready';
  appEl.dataset.mode = info.mode;
  actionZone.hidden = false;
  progressZone.hidden = true;
  errorZone.hidden = true;
  btnClose.disabled = false;
  setArcProgress(0);

  if (info.mode === 'uninstall') {
    topMeta.textContent = `UNINSTALL · CAPSIO ${info.version.toUpperCase()}`;
    modePill.hidden = false;
    modePill.textContent = `卸载路径 · ${info.installDir}`;
    headline.textContent = '卸载 Capsio';
    subline.textContent = '仅移除主程序、内置引擎与快捷方式';
    ctaLabel.textContent = '确认卸载 Capsio';
    ctaArrow.textContent = '→';
    btnSecondary.hidden = false;
    btnSecondary.textContent = '取消';
    pathBar.hidden = true;
    uninstallNote.hidden = false;
    return;
  }

  topMeta.textContent = `CAPSIO ${info.version.toUpperCase()} · WIN64`;
  pathDisplay.textContent = info.installDir;
  inputDir.value = info.installDir;
  pathBar.hidden = false;
  uninstallNote.hidden = true;
  btnSecondary.hidden = true;

  if (info.mode === 'upgrade') {
    modePill.hidden = false;
    modePill.textContent = info.existingVersion
      ? `覆盖升级 ${info.existingVersion} → ${info.version} · 保留研究数据`
      : '检测到已有安装 · 覆盖升级并保留研究数据';
    headline.textContent = '升级 Capsio';
    subline.textContent = '文献 · 笔记 · 实验 · 写作';
    ctaLabel.textContent = '立即更新 Capsio';
    ctaArrow.textContent = '→';
  } else {
    modePill.hidden = info.mode !== 'preview';
    if (info.mode === 'preview') modePill.textContent = '交互预览模式 · 模拟安装体验';
    headline.textContent = 'Capsio';
    subline.textContent = '文献 · 笔记 · 实验 · 写作';
    ctaLabel.textContent = '立即安装 Capsio';
    ctaArrow.textContent = '→';
  }
  updateDiskDisplay();
}

function openDrawer() {
  drawerBackdrop.hidden = false;
  drawer.classList.add('is-open');
  drawer.setAttribute('aria-hidden', 'false');
  appEl.classList.add('drawer-open');
}

function closeDrawer() {
  drawer.classList.remove('is-open');
  drawer.setAttribute('aria-hidden', 'true');
  appEl.classList.remove('drawer-open');
  setTimeout(() => {
    if (!drawer.classList.contains('is-open')) drawerBackdrop.hidden = true;
  }, 260);
}

function handleProgress(payload) {
  if (payload.phase === 'error') {
    currentState = 'error';
    appEl.dataset.state = 'error';
    btnClose.disabled = false;
    actionZone.hidden = true;
    progressZone.hidden = true;
    errorZone.hidden = false;
    headline.textContent = payload.headline || '安装未完成';
    subline.textContent = '请检查目录权限或磁盘空间后重试';
    errorMsg.textContent = payload.error || payload.detail || '发生未知错误';
    return;
  }

  if (payload.phase === 'done') {
    currentState = 'done';
    appEl.dataset.state = 'done';
    btnClose.disabled = false;
    setArcProgress(100);
    updateStages(3, true);
    actionZone.hidden = false;
    progressZone.hidden = true;
    errorZone.hidden = true;
    modePill.hidden = false;
    const secs = payload.elapsedSeconds ? `${payload.elapsedSeconds.toFixed(1)}s` : '';
    if (info.mode === 'uninstall') {
      topMeta.textContent = 'UNINSTALLED · DATA PRESERVED';
      modePill.textContent = 'CapsioData 研究数据已安全保留';
      headline.textContent = '已卸载 Capsio';
      subline.textContent = '随时欢迎再次回到 Capsio 工作区';
      ctaLabel.textContent = '完成并关闭';
      ctaArrow.textContent = '';
      btnSecondary.hidden = true;
      pathBar.hidden = true;
      uninstallNote.hidden = true;
    } else {
      topMeta.textContent = secs ? `READY · ${secs}` : 'READY';
      modePill.textContent = secs
        ? `部署完成 · 用时 ${secs} · 已启用轻量热更新`
        : '部署完成 · 已启用轻量热更新';
      headline.textContent = '已准备就绪';
      subline.textContent = payload.autoLaunching ? '正在为您启动 Capsio…' : info.installDir;
      ctaLabel.textContent = '打开 Capsio';
      ctaArrow.textContent = '↗';
      btnSecondary.hidden = false;
      btnSecondary.textContent = '关闭';
      pathBar.hidden = true;
      uninstallNote.hidden = true;
    }
    return;
  }

  // Installing / extracting / registering
  currentState = 'installing';
  appEl.dataset.state = 'installing';
  btnClose.disabled = true;
  closeDrawer();
  actionZone.hidden = true;
  progressZone.hidden = false;
  errorZone.hidden = true;
  modePill.hidden = true;

  const pct = Math.round(payload.percent || 0);
  setArcProgress(payload.percent || 0);
  updateStages(payload.stageIndex ?? 0, false);

  headline.textContent = `${payload.headline || '正在部署'} · ${pct}%`;
  subline.textContent =
    payload.etaSeconds > 0
      ? `正在高速展开组件 · 预计剩余 ${payload.etaSeconds} 秒`
      : '正在完成最后校验与系统注册';
  telemetryPath.textContent = payload.detail || '';
  const telemetryBits = [];
  if (payload.totalFiles > 0 && payload.filesDone > 0) {
    telemetryBits.push(
      `${payload.filesDone.toLocaleString('en-US')}/${payload.totalFiles.toLocaleString('en-US')}`,
    );
  }
  if (payload.speedMbps > 1) {
    telemetryBits.push(`${Math.round(payload.speedMbps)} MB/s`);
  }
  telemetrySpeed.textContent = telemetryBits.join(' · ');
  topMeta.textContent =
    payload.speedMbps > 1
      ? `DEPLOYING · ${Math.round(payload.speedMbps)} MB/S`
      : 'DEPLOYING · ZSTD';
}

async function beginAction() {
  if (currentState === 'done') {
    if (info.mode === 'uninstall') {
      await invoke?.('window_close');
    } else {
      await invoke?.('launch_capsio', { installDir: info.installDir });
    }
    return;
  }

  if (info.mode === 'uninstall') {
    await invoke?.('start_uninstall');
    return;
  }

  const options = {
    installDir: info.installDir,
    desktopShortcut: optDesktop.checked,
    startMenuShortcut: optStartMenu.checked,
    launchAfter: optLaunch.checked,
  };
  await invoke?.('start_install', { options });
}

btnPrimary.addEventListener('click', () => {
  void beginAction().catch((err) =>
    handleProgress({ phase: 'error', headline: '启动失败', error: String(err) }),
  );
});
btnSecondary.addEventListener('click', () => void invoke?.('window_close'));
btnMin.addEventListener('click', () => void invoke?.('window_minimize'));
btnClose.addEventListener('click', () => void invoke?.('window_close'));
btnErrorClose.addEventListener('click', () => void invoke?.('window_close'));
btnRetry.addEventListener('click', () => {
  renderReady();
  void beginAction();
});

btnOptions.addEventListener('click', openDrawer);
btnDrawerDone.addEventListener('click', closeDrawer);
drawerBackdrop.addEventListener('click', closeDrawer);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drawer.classList.contains('is-open')) {
    closeDrawer();
    return;
  }
  if (
    e.key === 'Enter' &&
    !drawer.classList.contains('is-open') &&
    document.activeElement !== inputDir &&
    (currentState === 'ready' || currentState === 'done') &&
    !btnPrimary.disabled
  ) {
    btnPrimary.click();
  }
});

btnBrowse.addEventListener('click', async () => {
  const picked = await invoke?.('pick_directory', { current: info.installDir });
  if (!picked) return;
  info.installDir = picked.installDir;
  info.freeBytes = picked.freeBytes;
  info.hasUserData = picked.hasUserData;
  inputDir.value = info.installDir;
  pathDisplay.textContent = info.installDir;
  updateDiskDisplay();
});

let diskCheckTimer = null;
inputDir.addEventListener('input', () => {
  info.installDir = inputDir.value.trim() || info.installDir;
  pathDisplay.textContent = info.installDir;
  clearTimeout(diskCheckTimer);
  diskCheckTimer = setTimeout(async () => {
    const res = await invoke?.('check_disk_space', { path: info.installDir });
    if (res) {
      info.freeBytes = res.freeBytes;
      info.hasUserData = res.hasUserData;
      updateDiskDisplay();
    }
  }, 250);
});

async function bootstrap() {
  buildDialTicks();
  requestAnimationFrame(animateLight);
  if (listen) {
    await listen('installer-progress', (ev) => handleProgress(ev.payload));
  }
  if (invoke) {
    info = await invoke('get_installer_info');
  }
  renderReady();
}

void bootstrap();
