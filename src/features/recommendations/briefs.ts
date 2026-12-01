import { toast } from '../../components/feedback';
import { t } from '../../i18n';
import { radar } from '../../platform/radar';
import { noticeAlert, noticeBrief, openRecommendations } from '../../stores/recommendations';

export {
  alertNotices,
  briefNotices,
  dismissAlert,
  dismissBrief,
  noticeAlert,
  noticeBrief,
  openRecommendations,
} from '../../stores/recommendations';

/** Collects briefs and alerts as they come; an alert also shows once. Returns the way to stop. */
export function followBriefs(engine = radar): () => void {
  const stops = [
    engine.briefs(noticeBrief),
    engine.alerts((alert) => {
      noticeAlert(alert);
      toast(t('新论文提醒：{title}', { title: alert.title }), {
        action: { label: t('查看'), run: () => openRecommendations(alert.projectId, alert.workId) },
      });
    }),
  ];
  return () => stops.forEach((stop) => void stop.then((unlisten) => unlisten()));
}
