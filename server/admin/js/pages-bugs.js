// Bug Center admin page: evening batch approval, repair run queue/logs,
// all-issues archive, and policy + Pull Worker token management.

import { del, get, post } from './api.js';
import { ago, card, chip, empty, esc, fields, fmt, frame, icon, seg, tile, time, toast } from './ui.js';

const SOURCE_LABEL = {
  desktop_error: '桌面端自动捕获',
  mobile_error: 'Android 自动捕获',
  server_error: '服务端 5xx',
  desktop_feedback: '桌面端用户反馈',
  mobile_feedback: 'Android 用户反馈',
  manual: '手动录入',
};

const STATUS_META = {
  pending_review: ['待审批', 'warn'],
  approved: ['已批准', 'pro'],
  queued: ['排队中', 'pro'],
  repairing: ['修复中', 'pro'],
  pr_opened: ['已提 PR', 'ok'],
  resolved: ['已解决', 'ok'],
  ignored: ['已忽略', ''],
};

const SEV_META = {
  critical: ['严重', 'bad'],
  high: ['高', 'warn'],
  medium: ['中', 'pro'],
  low: ['低', ''],
};

const RUN_META = {
  queued: ['排队中', 'pro'],
  running: ['执行中', 'pro'],
  succeeded: ['已完成', 'ok'],
  failed: ['失败', 'bad'],
  blocked: ['护栏拦截', 'warn'],
  cancelled: ['已取消', ''],
};

const RISK_META = {
  high: ['高注入风险', 'bad'],
  medium: ['中注入风险', 'warn'],
  low: ['低风险提示', ''],
};

const statusBadge = (status) => {
  const [label, cls] = STATUS_META[status] ?? [status, ''];
  return chip(esc(label), cls);
};

const sevBadge = (sev) => {
  const [label, cls] = SEV_META[sev] ?? [sev, ''];
  return chip(esc(label), cls);
};

const runBadge = (status) => {
  const [label, cls] = RUN_META[status] ?? [status, ''];
  return chip(esc(label), cls);
};

const selectedIds = new Set();

function syncSelectionUI() {
  const bar = document.querySelector('[data-bug-batch]');
  const count = document.querySelector('[data-bug-selected-count]');
  if (count) count.textContent = String(selectedIds.size);
  if (bar) bar.classList.toggle('has-selection', selectedIds.size > 0);
  document.querySelectorAll('[data-bug-batch-btn]').forEach((btn) => {
    btn.disabled = selectedIds.size === 0;
  });
}

function durationText(start, end) {
  if (!start) return '—';
  const ms = (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
}

function renderIssueRows(issues) {
  return issues
    .map((issue) => {
      const checked = selectedIds.has(issue.id) ? 'checked' : '';
      const risk = RISK_META[issue.injectionRisk];
      const metaParts = [
        SOURCE_LABEL[issue.source] ?? issue.source,
        issue.route ? issue.route : issue.page,
        issue.regressionCount > 0 ? `回归 ×${issue.regressionCount}` : '',
      ].filter(Boolean);
      return `<tr>
        <td class="bug-chk"><input type="checkbox" data-act="toggle-bug" data-id="${esc(issue.id)}" ${checked} aria-label="选择 ${esc(issue.title)}"></td>
        <td><div class="bug-badges">${sevBadge(issue.severity)} ${statusBadge(issue.status)}</div></td>
        <td class="wrap bug-title-cell">
          <button class="bug-title-link" data-act="inspect" data-id="${esc(issue.id)}">${esc(issue.title)}</button>
          <div class="bug-meta-line">
            <span class="muted">${esc(metaParts.join(' · '))}</span>
            ${risk ? chip(esc(risk[0]), risk[1]) : ''}
            ${issue.prUrl ? `<a class="bug-pr-link" href="${esc(issue.prUrl)}" target="_blank" rel="noopener noreferrer">查看 Draft PR</a>` : ''}
          </div>
        </td>
        <td class="num">${esc(issue.version || '—')}<div class="muted" style="font-size:11.5px">${esc(issue.platform || '—')}</div></td>
        <td class="n">${fmt(issue.occurrenceCount)}<div class="muted" style="font-size:11.5px">${fmt(issue.devices)} 设备</div></td>
        <td class="muted">${ago(issue.lastAt)}</td>
        <td class="n">
          <div class="bug-row-acts">
            <button class="btn sm" data-act="inspect" data-id="${esc(issue.id)}">审批详情</button>
            ${
              issue.status === 'pending_review' || issue.status === 'approved'
                ? `<button class="btn sm primary" data-act="quick-dispatch" data-id="${esc(issue.id)}">派发修复</button>`
                : ''
            }
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

function renderIssuesView(data, route, isReview) {
  const q = route.query;
  const s = data.summary;
  const page = Number(q.page) || 0;
  const PAGE = 50;
  const validIds = new Set(data.issues.map((item) => item.id));
  for (const id of [...selectedIds]) {
    if (!validIds.has(id)) selectedIds.delete(id);
  }
  const allSelected = data.issues.length > 0 && data.issues.every((item) => selectedIds.has(item.id));

  const toolbar = `<div class="toolbar">
    <label class="field" style="width:260px">${icon('search')}<input data-search placeholder="搜索标题、报错、路由或 ID，回车" value="${esc(q.q ?? '')}"></label>
    ${seg('severity', q.severity ?? 'all', [['all', '全部严重度'], ['critical', '严重'], ['high', '高'], ['medium', '中'], ['low', '低']])}
    ${seg('source', q.source ?? 'all', [['all', '全部来源'], ['desktop_error', '桌面报错'], ['mobile_error', 'Android 报错'], ['desktop_feedback', '桌面反馈'], ['mobile_feedback', 'Android 反馈'], ['server_error', '服务端']])}
    ${
      isReview
        ? ''
        : seg('status', q.status ?? 'all', [['all', '全部状态'], ['pending_review', '待审'], ['approved', '已批准'], ['pr_opened', '已提 PR'], ['resolved', '已解决'], ['ignored', '已忽略']])
    }
    <span class="grow"></span>
    ${
      s.approved > 0
        ? `<button class="btn primary" data-act="dispatch-approved">${icon('wrench')}派发全部已批准（${fmt(s.approved)}）</button>`
        : ''
    }
  </div>`;

  const batchBar = `<div class="bug-batch ${selectedIds.size ? 'has-selection' : ''}" data-bug-batch>
    <span>已勾选 <b class="num" data-bug-selected-count>${selectedIds.size}</b> 条</span>
    <span class="muted">晚 ${esc(data.settings.reviewTime)} 统一审批后，可一键派发给本机 Worker 执行自动修复并提 Draft PR</span>
    <span class="spacer"></span>
    <button class="btn sm primary" data-act="batch-approve-dispatch" data-bug-batch-btn ${selectedIds.size ? '' : 'disabled'}>批量批准并派发</button>
    <button class="btn sm" data-act="batch-approve" data-bug-batch-btn ${selectedIds.size ? '' : 'disabled'}>仅批量批准</button>
    <button class="btn sm" data-act="batch-resolve" data-bug-batch-btn ${selectedIds.size ? '' : 'disabled'}>标记已解决</button>
    <button class="btn sm" data-act="batch-ignore" data-bug-batch-btn ${selectedIds.size ? '' : 'disabled'}>批量忽略</button>
  </div>`;

  const table = data.issues.length
    ? `<div class="table-wrap"><table>
        <thead><tr>
          <th class="bug-chk"><input type="checkbox" data-act="toggle-all" ${allSelected ? 'checked' : ''} aria-label="全选当前页"></th>
          <th>级别 / 状态</th>
          <th>问题</th>
          <th>版本 / 平台</th>
          <th class="n">次数 / 设备</th>
          <th>最近</th>
          <th class="n">操作</th>
        </tr></thead>
        <tbody>${renderIssueRows(data.issues)}</tbody>
      </table></div>
      <div class="pager">
        <span>共 ${fmt(data.total)} 条 · 第 ${page + 1} 页</span>
        <button class="btn sm" data-act="set" data-key="page" data-value="${page - 1}" ${page ? '' : 'disabled'}>上一页</button>
        <button class="btn sm" data-act="set" data-key="page" data-value="${page + 1}" ${(page + 1) * PAGE < data.total ? '' : 'disabled'}>下一页</button>
      </div>`
    : empty(isReview ? '当前没有待审批或进行中的 Bug，状态良好。' : '还没有匹配条件的 Bug 记录。');

  return `${toolbar}${batchBar}${card(isReview ? '待审与进行中队列' : '全部 Bug 归档', table, { flush: true, sub: isReview ? `按审批状态与严重度排序` : `共 ${fmt(data.total)} 条` })}`;
}

function renderRunsView(data, route) {
  const runs = data.runs ?? [];
  const filter = route.query.runStatus ?? 'all';
  const rows = runs
    .map(
      (run) => `<tr>
        <td>
          <div class="num" style="font-weight:550">${esc(run.id)}</div>
          <button class="link" style="text-align:left" data-act="inspect" data-id="${esc(run.issueId)}">${esc(run.issueTitle || run.issueId)}</button>
        </td>
        <td>
          <div class="bug-badges">
            ${runBadge(run.status)}
            ${run.dryRun ? chip('Dry Run') : ''}
            ${run.redCheckVerified ? chip('Red-Check ✓', 'ok') : ''}
            ${run.testsPassed ? chip('Tests ✓', 'ok') : ''}
          </div>
        </td>
        <td>${esc(run.runner)}<div class="muted" style="font-size:11.5px">${esc(run.workerName || '待认领')}</div></td>
        <td>
          ${run.prUrl ? `<a class="bug-pr-link" href="${esc(run.prUrl)}" target="_blank" rel="noopener noreferrer">打开 Draft PR</a>` : `<span class="muted">${esc(run.branchName || '—')}</span>`}
        </td>
        <td class="muted num">${time(run.createdAt)}<div style="font-size:11.5px">耗时 ${durationText(run.startedAt, run.finishedAt)}</div></td>
        <td class="n">
          <div class="bug-row-acts">
            <button class="btn sm" data-act="inspect-run" data-id="${esc(run.id)}">日志与 Diff</button>
            ${
              run.status === 'queued' || run.status === 'running'
                ? `<button class="btn sm danger" data-act="cancel-run" data-id="${esc(run.id)}">取消</button>`
                : ''
            }
          </div>
        </td>
      </tr>`,
    )
    .join('');

  return `
    <div class="toolbar">
      ${seg('runStatus', filter, [['all', '全部任务'], ['queued', '排队中'], ['running', '执行中'], ['succeeded', '已完成'], ['failed', '失败'], ['blocked', '护栏拦截']])}
      <span class="grow"></span>
      <span class="muted">本机 Pull Worker 主动拉取排队任务，绝不自动合并 PR</span>
    </div>
    ${card(
      '自动修复任务队列',
      runs.length
        ? `<div class="table-wrap"><table><thead><tr><th>任务 / 关联 Bug</th><th>状态与验证</th><th>Runner / Worker</th><th>Draft PR / 分支</th><th>时间</th><th class="n">操作</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : empty('还没有自动修复任务。批准 Bug 后点击派发即可进入队列。'),
      { flush: true },
    )}`;
}

function renderSettingsView(data) {
  const s = data.settings;
  const workers = data.workers ?? [];
  const workerRows = workers
    .map(
      (w) => `<tr>
        <td><b>${esc(w.name)}</b><div class="muted num" style="font-size:11.5px">${esc(w.id)}</div></td>
        <td>${w.revokedAt ? chip('已吊销') : w.online ? chip('在线', 'ok') : chip('离线', 'warn')}</td>
        <td>${esc(w.hostname || '—')}</td>
        <td>${w.runners.length ? w.runners.map((r) => chip(esc(r))).join(' ') : '<span class="muted">—</span>'}</td>
        <td class="muted">${ago(w.lastSeenAt)}</td>
        <td class="n">${w.revokedAt ? '—' : `<button class="btn sm danger" data-act="revoke-worker" data-id="${esc(w.id)}">吊销</button>`}</td>
      </tr>`,
    )
    .join('');

  return `
    <div class="grid g2">
      ${card(
        '每日审批与修复护栏',
        `<div class="bug-form" data-bug-settings>
          <div class="form-2">
            <div class="form-row">
              <label>每日统一审批时间（北京时间）</label>
              <input class="text num" name="reviewTime" value="${esc(s.reviewTime)}" placeholder="20:00">
            </div>
            <div class="form-row">
              <label>每日自动修复任务上限</label>
              <input class="text num" type="number" min="1" max="50" name="dailyRepairLimit" value="${esc(s.dailyRepairLimit)}">
            </div>
          </div>
          <div class="form-2">
            <div class="form-row">
              <label>默认修复 Agent Runner</label>
              <select class="text" name="defaultRunner">
                <option value="codex" ${s.defaultRunner === 'codex' ? 'selected' : ''}>Codex CLI（推荐）</option>
                <option value="claude" ${s.defaultRunner === 'claude' ? 'selected' : ''}>Claude Code CLI</option>
                <option value="mock" ${s.defaultRunner === 'mock' ? 'selected' : ''}>Mock（演练测试用）</option>
              </select>
            </div>
            <div class="form-row">
              <label>定时自动派发已批准队列（可选）</label>
              <div class="bug-inline-ctrl">
                <label class="check"><input type="checkbox" name="autoDispatchEnabled" ${s.autoDispatchEnabled ? 'checked' : ''}> 启用</label>
                <input class="text num" style="width:96px" name="autoDispatchTime" value="${esc(s.autoDispatchTime)}" placeholder="20:30">
              </div>
            </div>
          </div>
          <div class="form-2">
            <div class="form-row">
              <label>单次修复最大修改文件数</label>
              <input class="text num" type="number" min="1" max="50" name="maxChangedFiles" value="${esc(s.maxChangedFiles)}">
            </div>
            <div class="form-row">
              <label>单次修复最大改动行数</label>
              <input class="text num" type="number" min="20" max="4000" name="maxChangedLines" value="${esc(s.maxChangedLines)}">
            </div>
          </div>
          <div class="form-row">
            <label>禁止 AI 修改的敏感路径（每行一条 Glob）</label>
            <textarea class="text" style="height:108px" name="forbiddenPaths">${esc((s.forbiddenPaths ?? []).join('\n'))}</textarea>
          </div>
          <div class="form-row">
            <label>飞书审批提醒 Webhook（预留配置位）</label>
            <input class="text" name="feishuWebhook" value="${esc(s.feishuWebhook)}" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/...">
            <div class="hint">${esc(s.feishuNote)}</div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:8px">
            <button class="btn primary" data-act="save-settings">保存策略</button>
          </div>
        </div>`,
      )}
      ${card(
        '本机 Pull Worker',
        `<div class="note" style="margin-bottom:12px">${icon('info')}<span>开发机运行 <code>pnpm autobug:worker</code> 主动拉取已批准任务，无需开放公网端口。Worker 在独立 <code>git worktree</code> 中复现、修复、跑完测试后仅提 Draft PR。</span></div>
        ${
          workers.length
            ? `<div class="table-wrap"><table><thead><tr><th>名称</th><th>状态</th><th>主机</th><th>可用 Runner</th><th>最近心跳</th><th></th></tr></thead><tbody>${workerRows}</tbody></table></div>`
            : empty('还没有创建 Worker 令牌。点击右上角创建后在开发机运行即可上线。')
        }`,
        { actions: `<button class="btn sm primary" data-act="new-worker">${icon('plus')}创建 Worker 令牌</button>` },
      )}
    </div>`;
}

function issueDialog(detail, settings) {
  const { issue, events, runs } = detail;
  const latest = events[0] ?? null;
  const screenshotEvent = events.find((e) => e.screenshotData);
  const riskWarn =
    issue.injectionRisk === 'high' || issue.injectionRisk === 'medium'
      ? `<div class="note warn">${icon('alert')}<span>检测到潜在提示词注入特征（${esc(issue.injectionRisk)} · ${issue.injectionScore} 分）：${esc(issue.injectionReasons.join('；'))}。请人工确认内容安全后再批准修复。</span></div>`
      : '';
  const crumbs = latest?.breadcrumbs?.length
    ? `<details class="error-detail"><summary><b>最近操作轨迹（${latest.breadcrumbs.length} 条）</b></summary><pre class="error-stack">${esc(latest.breadcrumbs.map((b) => `[${b.timestamp}] (${b.category}/${b.level}) ${b.message}`).join('\n'))}</pre></details>`
    : '';
  const shotHtml = screenshotEvent
    ? `<div><div class="mini-h">用户附带截图</div><img class="bug-shot" src="${esc(screenshotEvent.screenshotData)}" alt="用户反馈截图"></div>`
    : '';
  const stackText = issue.symbolicatedStack || issue.stack || latest?.stack || '';
  const runsHtml = runs.length
    ? `<div class="mini-h">历史修复记录（${runs.length} 次）</div>
       <div class="bug-run-mini">${runs
         .slice(0, 5)
         .map(
           (r) =>
             `<div class="bug-run-mini-row">${runBadge(r.status)} <span class="num">${esc(r.id)}</span> · ${esc(r.runner)} · ${time(r.createdAt)} ${r.prUrl ? `<a class="bug-pr-link" href="${esc(r.prUrl)}" target="_blank" rel="noopener noreferrer">Draft PR</a>` : ''} <button class="link" data-act="inspect-run" data-id="${esc(r.id)}">看日志</button></div>`,
         )
         .join('')}</div>`
    : '';

  return frame(
    `Bug 审批详情 · ${esc(issue.id)}`,
    `<div class="bug-badges">
       ${sevBadge(issue.severity)}
       ${statusBadge(issue.status)}
       ${chip(esc(SOURCE_LABEL[issue.source] ?? issue.source))}
       ${issue.version ? chip(`v${esc(issue.version)}`) : ''}
       ${issue.platform ? chip(esc(issue.platform)) : ''}
       ${issue.regressionCount > 0 ? chip(`回归 ×${issue.regressionCount}`, 'bad') : ''}
     </div>
     <div style="font-size:15px;font-weight:600">${esc(issue.title)}</div>
     <div class="muted" style="font-size:12px">
       发生 ${fmt(issue.occurrenceCount)} 次 · 影响 ${fmt(issue.devices)} 台设备 · 首次 ${time(issue.firstAt)} · 最近 ${time(issue.lastAt)}
       ${issue.route ? ` · 路由 ${esc(issue.route)}` : ''}
       ${issue.user ? ` · 最近用户 ${esc(issue.user)}` : ''}
     </div>
     ${riskWarn}
     ${issue.description ? `<div class="preview"><div class="mini-h">问题描述</div><div class="wrap">${esc(issue.description)}</div></div>` : ''}
     ${stackText ? `<details class="error-detail" open><summary><b>错误堆栈</b></summary><pre class="error-stack">${esc(stackText)}</pre></details>` : ''}
     ${crumbs}
     ${shotHtml}
     ${runsHtml}
     <input type="hidden" name="issueId" value="${esc(issue.id)}">
     <div class="form-row">
       <label>给 AI 修复 Agent 的补充说明（可选，会随审批快照绑定）</label>
       <textarea class="text" name="instructions" placeholder="例如：优先检查某模块的空值处理，不要改动公共接口签名">${esc(issue.repairInstructions || '')}</textarea>
     </div>
     <div class="form-2">
       <div class="form-row">
         <label>执行 Runner</label>
         <select class="text" name="runner">
           <option value="codex" ${(issue.preferredRunner || settings.defaultRunner) === 'codex' ? 'selected' : ''}>Codex CLI</option>
           <option value="claude" ${(issue.preferredRunner || settings.defaultRunner) === 'claude' ? 'selected' : ''}>Claude Code CLI</option>
           <option value="mock" ${(issue.preferredRunner || settings.defaultRunner) === 'mock' ? 'selected' : ''}>Mock（演练）</option>
         </select>
       </div>
       <div class="form-row">
         <label>运行模式</label>
         <label class="check" style="margin-top:6px"><input type="checkbox" name="dryRun" ${issue.dryRun ? 'checked' : ''}> Dry Run（仅本地验证，不推送 GitHub PR）</label>
       </div>
     </div>`,
    `<button class="btn" data-act="set-bug-status" data-id="${esc(issue.id)}" data-status="ignored">忽略</button>
     <button class="btn" data-act="set-bug-status" data-id="${esc(issue.id)}" data-status="resolved">标记已解决</button>
     <span style="flex:1"></span>
     <button class="btn" data-act="approve-only">仅批准</button>
     <button class="btn primary" data-act="approve-dispatch">批准并立即修复</button>`,
    true,
  );
}

function runDialog(run) {
  const logs = run.logs.length
    ? run.logs.map((l) => `[${String(l.at).slice(11, 19)}] [${l.level}] ${l.message}`).join('\n')
    : '（尚无日志输出）';
  return frame(
    `修复任务详情 · ${esc(run.id)}`,
    `<div class="bug-badges">
       ${runBadge(run.status)}
       ${chip(esc(run.runner))}
       ${run.dryRun ? chip('Dry Run') : ''}
       ${run.redCheckVerified ? chip('Red-Check 已验证', 'ok') : ''}
       ${run.testsPassed ? chip('验证测试通过', 'ok') : ''}
     </div>
     <dl class="kv">
       <dt>关联 Bug</dt><dd>${esc(run.issueTitle || run.issueId)}</dd>
       <dt>执行 Worker</dt><dd>${esc(run.workerName || '等待本机 Worker 认领')}</dd>
       <dt>分支</dt><dd class="num">${esc(run.branchName || '—')}</dd>
       <dt>Draft PR</dt><dd>${run.prUrl ? `<a class="bug-pr-link" href="${esc(run.prUrl)}" target="_blank" rel="noopener noreferrer">${esc(run.prUrl)}</a>` : '—'}</dd>
       <dt>时间</dt><dd class="num">${time(run.createdAt)} · 耗时 ${durationText(run.startedAt, run.finishedAt)}</dd>
     </dl>
     ${run.errorMessage ? `<div class="note warn">${icon('alert')}<span>${esc(run.errorMessage)}</span></div>` : ''}
     ${run.summary ? `<div class="preview"><div class="mini-h">AI 修复摘要</div><div class="wrap">${esc(run.summary)}</div></div>` : ''}
     ${run.diffStat ? `<details class="error-detail" open><summary><b>变更统计</b></summary><pre class="error-stack">${esc(run.diffStat)}</pre></details>` : ''}
     ${run.diffPreview ? `<details class="error-detail"><summary><b>Diff 预览</b></summary><pre class="error-stack">${esc(run.diffPreview)}</pre></details>` : ''}
     <details class="error-detail" open><summary><b>执行日志（${run.logs.length} 行）</b></summary><pre class="error-stack">${esc(logs)}</pre></details>`,
    `<button class="btn primary" data-act="close">关闭</button>`,
    true,
  );
}

export const bugsPage = {
  title: () => 'Bug 中心',
  async load(route) {
    const tab = route.query.tab || 'review';
    const PAGE = 50;
    const params = new URLSearchParams({
      tab: tab === 'all' ? 'all' : 'review',
      status: route.query.status ?? 'all',
      source: route.query.source ?? 'all',
      severity: route.query.severity ?? 'all',
      q: route.query.q ?? '',
      limit: String(PAGE),
      offset: String((Number(route.query.page) || 0) * PAGE),
    });
    const base = await get(`/bugs?${params}`);
    if (tab === 'runs') {
      const runStatus = route.query.runStatus ?? 'all';
      const runs = await get(`/bugs/runs?status=${encodeURIComponent(runStatus)}`);
      return { ...base, runs: runs.runs };
    }
    if (tab === 'settings') {
      const workers = await get('/bugs/workers');
      return { ...base, workers: workers.workers };
    }
    return base;
  },
  view(data, route) {
    const tab = route.query.tab || 'review';
    const s = data.summary;
    const tabs = [
      ['review', `每日审批（${fmt(s.pendingReview + s.approved)}）`],
      ['runs', `修复任务（${fmt(s.queued + s.repairing)}）`],
      ['all', '全部归档'],
      ['settings', '策略与 Worker'],
    ];
    const tiles = `<div class="tiles bug-tiles">
      ${tile('待审 Bug', fmt(s.pendingReview), s.pendingCritical ? `<span class="down">严重 ${fmt(s.pendingCritical)} 条</span> · 晚 ${esc(s.reviewTime)} 审批` : `晚 ${esc(s.reviewTime)} 统一审批`, 'data-act="set" data-key="tab" data-value="review"')}
      ${tile('已批准待派发', fmt(s.approved), s.approved ? '可一键批量派发修复' : '暂无积压')}
      ${tile('排队 / 修复中', fmt(s.queued + s.repairing), `排队 ${fmt(s.queued)} · 执行中 ${fmt(s.repairing)}`, 'data-act="set" data-key="tab" data-value="runs"')}
      ${tile('已提 Draft PR', fmt(s.prOpened), '等待人工代码 Review 合并')}
      ${tile('本机 Worker', s.onlineWorkers > 0 ? `在线 (${fmt(s.onlineWorkers)})` : '离线', `今日任务 ${fmt(s.todayRuns)} / ${fmt(s.dailyRepairLimit)}`, 'data-act="set" data-key="tab" data-value="settings"')}
    </div>`;

    const tabBar = `<div class="tabs">${tabs
      .map(
        ([key, label]) =>
          `<button class="${tab === key ? 'on' : ''}" data-act="set" data-key="tab" data-value="${key}">${label}</button>`,
      )
      .join('')}</div>`;

    let body = '';
    if (tab === 'runs') body = renderRunsView(data, route);
    else if (tab === 'settings') body = renderSettingsView(data);
    else body = renderIssuesView(data, route, tab === 'review');

    return `${tiles}${tabBar}${body}`;
  },
  act: {
    'toggle-bug'(el) {
      if (el.checked) selectedIds.add(el.dataset.id);
      else selectedIds.delete(el.dataset.id);
      syncSelectionUI();
    },
    'toggle-all'(el) {
      document.querySelectorAll('input[data-act="toggle-bug"]').forEach((box) => {
        box.checked = el.checked;
        if (el.checked) selectedIds.add(box.dataset.id);
        else selectedIds.delete(box.dataset.id);
      });
      syncSelectionUI();
    },
    async inspect(el, ctx) {
      const detail = await get(`/bugs/${encodeURIComponent(el.dataset.id)}`);
      ctx.dialog(issueDialog(detail, ctx.data.settings));
    },
    async 'inspect-run'(el, ctx) {
      const { run } = await get(`/bugs/runs/${encodeURIComponent(el.dataset.id)}`);
      ctx.dialog(runDialog(run));
    },
    async 'approve-only'(_el, ctx) {
      const f = fields();
      await post(`/bugs/${encodeURIComponent(f.issueId)}/approve`, {
        instructions: f.instructions,
        runner: f.runner,
        dryRun: f.dryRun,
        dispatchNow: false,
      });
      ctx.close();
      toast('已批准，加入待派发队列');
      await ctx.reload();
    },
    async 'approve-dispatch'(_el, ctx) {
      const f = fields();
      await post(`/bugs/${encodeURIComponent(f.issueId)}/approve`, {
        instructions: f.instructions,
        runner: f.runner,
        dryRun: f.dryRun,
        dispatchNow: true,
      });
      ctx.close();
      toast('已批准并派发修复任务，等待本机 Worker 认领');
      await ctx.reload();
    },
    async 'quick-dispatch'(el, ctx) {
      await post(`/bugs/${encodeURIComponent(el.dataset.id)}/approve`, { dispatchNow: true });
      toast('已批准并派发给修复队列');
      await ctx.reload();
    },
    async 'set-bug-status'(el, ctx) {
      await post(`/bugs/${encodeURIComponent(el.dataset.id)}/status`, { status: el.dataset.status });
      ctx.close();
      toast('已更新 Bug 状态');
      await ctx.reload();
    },
    async 'dispatch-approved'(_el, ctx) {
      const res = await post('/bugs/dispatch', {});
      if (res.skippedForLimit) {
        toast(`已达到今日自动修复上限（${res.limit} 条）`, true);
      } else if (!res.dispatched.length) {
        toast('没有待派发的已批准 Bug');
      } else {
        toast(`已派发 ${res.dispatched.length} 条修复任务进入 Worker 队列`);
      }
      await ctx.reload();
    },
    async 'batch-approve-dispatch'(_el, ctx) {
      const ids = [...selectedIds];
      const res = await post('/bugs/batch', { ids, action: 'approve_and_dispatch' });
      selectedIds.clear();
      toast(`已批量批准并派发 ${res.count} 条 Bug`);
      await ctx.reload();
    },
    async 'batch-approve'(_el, ctx) {
      const ids = [...selectedIds];
      const res = await post('/bugs/batch', { ids, action: 'approve' });
      selectedIds.clear();
      toast(`已批量批准 ${res.count} 条 Bug`);
      await ctx.reload();
    },
    async 'batch-resolve'(_el, ctx) {
      const ids = [...selectedIds];
      const res = await post('/bugs/batch', { ids, action: 'resolve' });
      selectedIds.clear();
      toast(`已标记 ${res.count} 条 Bug 为已解决`);
      await ctx.reload();
    },
    async 'batch-ignore'(_el, ctx) {
      const ids = [...selectedIds];
      const res = await post('/bugs/batch', { ids, action: 'ignore' });
      selectedIds.clear();
      toast(`已忽略 ${res.count} 条 Bug`);
      await ctx.reload();
    },
    async 'cancel-run'(el, ctx) {
      await post(`/bugs/runs/${encodeURIComponent(el.dataset.id)}/cancel`, {});
      toast('已取消修复任务，Bug 已退回已批准状态');
      await ctx.reload();
    },
    async 'save-settings'(_el, ctx) {
      const root = document.querySelector('[data-bug-settings]');
      if (!root) return;
      const val = (name) => root.querySelector(`[name="${name}"]`);
      const forbiddenPaths = val('forbiddenPaths')
        .value.split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await post('/bugs/settings', {
        reviewTime: val('reviewTime').value.trim(),
        dailyRepairLimit: Number(val('dailyRepairLimit').value),
        defaultRunner: val('defaultRunner').value,
        autoDispatchEnabled: val('autoDispatchEnabled').checked,
        autoDispatchTime: val('autoDispatchTime').value.trim(),
        maxChangedFiles: Number(val('maxChangedFiles').value),
        maxChangedLines: Number(val('maxChangedLines').value),
        feishuWebhook: val('feishuWebhook').value.trim(),
        forbiddenPaths,
      });
      toast('Bug 中心策略已保存并记入审计');
      await ctx.reload();
    },
    'new-worker'(_el, ctx) {
      ctx.dialog(
        frame(
          '创建本机 Worker 令牌',
          `<div class="form-row"><label>Worker 名称</label><input class="text" name="name" placeholder="例如：Win-Dev-PC" value="Win-Dev-PC"></div>
           <div class="note">${icon('info')}<span>令牌创建后仅展示一次，请妥善保存在本机环境变量中，切勿提交到 Git 仓库。</span></div>`,
          '<button class="btn" data-act="close">取消</button><button class="btn primary" data-act="do-new-worker">创建</button>',
        ),
      );
    },
    async 'do-new-worker'(_el, ctx) {
      const { worker } = await post('/bugs/workers', { name: fields().name });
      const origin = location.origin;
      const cmd = `$env:CAPSIO_AUTOBUG_SERVER="${origin}"\n$env:CAPSIO_AUTOBUG_WORKER_TOKEN="${worker.token}"\npnpm autobug:worker`;
      ctx.dialog(
        frame(
          `Worker 令牌已创建 · ${esc(worker.name)}`,
          `<div class="note warn">${icon('alert')}<span>请立即复制以下令牌和启动命令，关闭弹窗后无法再次查看明文令牌。</span></div>
           <div class="form-row"><label>Worker Token</label><div class="codes">${esc(worker.token)}</div></div>
           <div class="form-row"><label>在 Capsio 仓库目录启动（PowerShell）</label><pre class="codes" style="margin:0;white-space:pre-wrap">${esc(cmd)}</pre></div>`,
          '<button class="btn primary" data-act="close">我已保存</button>',
          true,
        ),
      );
      await ctx.reload();
    },
    async 'revoke-worker'(el, ctx) {
      await del(`/bugs/workers/${encodeURIComponent(el.dataset.id)}`);
      toast('已吊销该 Worker 令牌');
      await ctx.reload();
    },
  },
};
