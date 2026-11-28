import { locale, t } from '.';

/** Short relative time for lists: 刚刚, 5 分钟前, 昨天, 3 天前, then the date. */
export function relativeTime(value?: string | null) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const minutes = Math.floor((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return t('刚刚');
  if (minutes < 60) return t('{count} 分钟前', { count: minutes });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / 86400000);
  if (days <= 0) return t('{count} 小时前', { count: Math.max(1, Math.floor(minutes / 60)) });
  if (days === 1) return t('昨天');
  if (days < 8) return t('{count} 天前', { count: days });
  return date.toLocaleDateString(locale());
}

/** A file's size in B, KB or MB, with one decimal above a kilobyte. */
export const fileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
