import { createStore } from 'zustand/vanilla';
import type { AlertEvent, BriefEvent } from '../platform/radar';
import { emit } from '../platform/events';

/** Daily briefs made in the background and not looked at yet: one per project, for the
 *  notification centre. */
export const briefNotices = createStore<{ items: BriefEvent[] }>(() => ({ items: [] }));

/** Recommendations worth telling at once and not looked at yet, newest first. */
export const alertNotices = createStore<{ items: AlertEvent[] }>(() => ({ items: [] }));

export function noticeBrief(brief: BriefEvent) {
  const others = briefNotices.getState().items.filter((item) => item.projectId !== brief.projectId);
  briefNotices.setState({ items: [brief, ...others] });
}

export function dismissBrief(projectId: string) {
  const { items } = briefNotices.getState();
  if (items.some((item) => item.projectId === projectId))
    briefNotices.setState({ items: items.filter((item) => item.projectId !== projectId) });
  const alerts = alertNotices.getState().items;
  if (alerts.some((item) => item.projectId === projectId))
    alertNotices.setState({ items: alerts.filter((item) => item.projectId !== projectId) });
}

export function noticeAlert(alert: AlertEvent) {
  const others = alertNotices.getState().items.filter((item) => item.workId !== alert.workId);
  alertNotices.setState({ items: [alert, ...others] });
}

export function dismissAlert(workId: string) {
  const { items } = alertNotices.getState();
  alertNotices.setState({ items: items.filter((item) => item.workId !== workId) });
}

/** Shows a project's recommendations, `item` first when given; looking at them settles its
 *  notice. */
export function openRecommendations(projectId: string, item?: string) {
  dismissBrief(projectId);
  emit('capsio-open-recommendations', { projectId, item });
}
