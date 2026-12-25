import { t, translateError } from '../../i18n';

export type SyncProblemKind = 'transfer' | 'action';

export type SyncProblem = {
  kind: SyncProblemKind;
  /** Short friendly label for status pills and badges. */
  statusLabel: string;
  /** Notification title for a project. */
  notificationTitle(projectName: string): string;
  /** User-friendly explanation without internal hashes or raw transport errors. */
  detail: string;
};

const FILE_PATH_PREFIX = /^([^\n：:]+?)(?:：|:\s+)(.+)$/s;
const KNOWN_FILE_EXT =
  /\.(?:pdf|json|md|markdown|txt|tex|bib|py|ipynb|csv|tsv|png|jpe?g|webp|svg|zip|docx?|xlsx?|pptx?)$/i;
const SENTENCE_PREFIX =
  /^(?:OSS|HTTP|CAPSIO_ERR|Error|协作|同步|本地|文件|登录|工作区|项目|服务器|连接|请求|上传|下载|读取|保存|无法)/i;

const TRANSIENT_PATTERN =
  /sync\.oss_(?:upload|download)_(?:failed|status)|OSS\s*(?:上传失败|下载失败|upload failed|download failed)|collab\.connect_failed|协作服务器连接失败|Failed to connect to the collaboration server|HTTP\s*(?:408|429|500|502|503|504)|timed?\s*out|timeout|超时|连接中断|connection\s*(?:reset|refused|closed|aborted)|network\s*(?:error|unreachable)|dns\s*error|broken\s*pipe|unexpected\s*eof|temporarily\s*unavailable/i;
const SYMLINK_PATTERN = /符号链接|目录联接|symlink|junction/i;
const TOO_LARGE_PATTERN = /200\s*Mi?B|sync\.file_too_large|exceeds the 200 MiB limit/i;
const AUTH_PATTERN =
  /登录已失效|请先登录|auth\.session_ended|auth\.sign_in_required|session has expired|please sign in/i;

/** Turns internal sync paths (e.g. `.scientify/translations/<sha>.pdf` or `note-<uuid>.json`) into readable labels. */
export function humanizeSyncPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return '';
  if (/^(?:\.scientify|\.capsio)\/translations\//i.test(normalized)) return t('译文文件');
  if (/^(?:notes?\/)?note-[0-9a-f-]{12,}\.json$/i.test(normalized)) return t('项目笔记');
  if (/^(?:docs?\/)?(?:doc-)?[0-9a-f-]{16,}\.json$/i.test(normalized)) return t('项目文档');
  if (/^(?:\.scientify|\.capsio)\//i.test(normalized)) return t('项目数据文件');
  const base = normalized.split('/').pop() ?? normalized;
  if (/^[0-9a-f]{32,}\.pdf$/i.test(base)) return t('论文文件');
  if (/^[0-9a-f-]{24,}\.json$/i.test(base)) return t('项目数据文件');
  return base;
}

function splitPathPrefix(raw: string): { target: string | null; reason: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(FILE_PATH_PREFIX);
  if (!match) return { target: null, reason: trimmed };
  const candidate = match[1].trim();
  const rest = match[2].trim();
  if (
    !candidate ||
    !rest ||
    SENTENCE_PREFIX.test(candidate) ||
    (!candidate.includes('/') && !KNOWN_FILE_EXT.test(candidate))
  ) {
    return { target: null, reason: trimmed };
  }
  return { target: humanizeSyncPath(candidate) || null, reason: rest };
}

/**
 * Classifies and formats a sync error into calm, user-friendly copy.
 * Transient OSS/network transfer interruptions are shown as "waiting to resume transfer"
 * rather than alarming red failure messages.
 */
export function describeSyncProblem(rawError: string): SyncProblem {
  const firstLine =
    rawError
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? rawError.trim();
  const { target, reason } = splitPathPrefix(firstLine);
  const localized = translateError(reason);
  const probe = `${reason}\n${localized}`;

  if (AUTH_PATTERN.test(probe)) {
    return {
      kind: 'action',
      statusLabel: t('需要登录'),
      notificationTitle: (name) => t('「{name}」需要重新登录', { name }),
      detail: t('登录状态已过期，请重新登录后继续同步。'),
    };
  }
  if (SYMLINK_PATTERN.test(probe)) {
    return {
      kind: 'action',
      statusLabel: t('需要处理'),
      notificationTitle: (name) => t('「{name}」同步需要处理', { name }),
      detail: t('项目目录内存在符号链接或快捷目录，已跳过该路径；移除后即可恢复完整同步。'),
    };
  }
  if (TOO_LARGE_PATTERN.test(probe)) {
    return {
      kind: 'action',
      statusLabel: t('需要处理'),
      notificationTitle: (name) => t('「{name}」同步需要处理', { name }),
      detail: target
        ? t('{item}超过 200 MB 上限，已跳过同步。', { item: target })
        : t('单个文件超过 200 MB 上限，已跳过同步。'),
    };
  }
  if (TRANSIENT_PATTERN.test(probe)) {
    return {
      kind: 'transfer',
      statusLabel: t('文件待续传'),
      notificationTitle: (name) => t('「{name}」部分文件待续传', { name }),
      detail: target
        ? t('{item}正在等待继续传输，网络恢复后会自动完成。', { item: target })
        : t('部分文件正在等待继续传输，网络恢复后会自动完成。'),
    };
  }
  return {
    kind: 'action',
    statusLabel: t('同步异常'),
    notificationTitle: (name) => t('「{name}」同步需要处理', { name }),
    detail: target ? `${target}：${localized}` : localized,
  };
}
