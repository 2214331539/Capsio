import { t } from '../i18n';
import type { Workspace } from './workspace';

/** One wording for experiment records, recorded runs and environment tasks. */
const labels = new Map([
  ['planned', '计划中'],
  ['running', '运行中'],
  ['completed', '已完成'],
  ['failed', '失败'],
  ['cancelled', '已取消'],
  ['interrupted', '已中断'],
]);

/** States a manual experiment record can be given by hand. */
export const MANUAL_STATUSES: readonly string[] = ['planned', 'running', 'completed', 'failed'];

/** The localized label for a status; values from older records are shown as stored. */
export const statusLabel = (status: string) => t(labels.get(status) ?? status);

export function experimentsFor(data: Workspace | null, project: string) {
  return (data?.experiments ?? []).filter((experiment) => experiment.project === project);
}

export function sameCodeRoot(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const normalize = (value: string) => {
    const path = value
      .replace(/^\\\\\?\\/, '')
      .replaceAll('\\', '/')
      .replace(/\/$/, '');
    return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
  };
  return normalize(a) === normalize(b);
}
