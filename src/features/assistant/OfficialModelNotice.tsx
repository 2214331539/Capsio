import { Button } from '../../components/primitives';
import { t } from '../../i18n';
import type { OfficialModelProblem } from '../../platform/collaboration';
import { openUpgrade } from '../../stores/upgrade';
import { emit } from '../../platform/events';

export const openAccountSettings = () => emit('capsio-open-settings', 'account');

const TEXT: Record<OfficialModelProblem, { title: string; detail: string }> = {
  service_unavailable: {
    title: '官方模型暂未开放',
    detail: '官方模型服务目前尚未对外开放，请先切换为自己的 API 密钥或本地模型继续使用。',
  },
  quota_exhausted: {
    title: '官方模型额度已用完',
    detail: '这条消息没有发出。可以用兑换码补充额度，等下个周期恢复，或改用自己的模型密钥。',
  },
  daily_limit: {
    title: '今天的用量已到单日上限',
    detail: '明天 0 点恢复。单日上限防止对话失控时用光整月的额度；也可以改用自己的模型密钥。',
  },
  model_not_in_plan: {
    title: '当前套餐不包含这个模型',
    detail: '这个模型需要个人专业版。可以升级，或换一个模型。',
  },
  rate_limited: {
    title: '请求太频繁',
    detail: '同时进行的对话太多或请求太快，请稍等再试。',
  },
  account_disabled: {
    title: '账号已停用',
    detail: '无法使用官方模型。如有疑问请联系我们。',
  },
  model_token_invalid: {
    title: '官方模型连接已失效',
    detail: '这台电脑的官方模型令牌被移除了，重新连接即可。',
  },
};

/** What to do when the official model refused a request, in place of the raw error. */
export function OfficialModelNotice({
  problem,
  onChooseModel,
  onReconnect,
}: {
  problem: OfficialModelProblem;
  onChooseModel(): void;
  onReconnect(): void;
}) {
  const text = TEXT[problem];
  return (
    <div className="sf-official-notice">
      <strong>{t(text.title)}</strong>
      <p>{t(text.detail)}</p>
      <div>
        {problem === 'model_token_invalid' ? (
          <Button variant="ghost" size="sm" onClick={onReconnect}>
            {t('重新连接')}
          </Button>
        ) : null}
        {problem === 'model_not_in_plan' ? (
          <Button variant="ghost" size="sm" onClick={() => openUpgrade()}>
            {t('升级到专业版')}
          </Button>
        ) : null}
        {problem === 'quota_exhausted' ? (
          <Button variant="ghost" size="sm" onClick={openAccountSettings}>
            {t('账号与订阅')}
          </Button>
        ) : null}
        {problem !== 'account_disabled' &&
        problem !== 'model_token_invalid' &&
        problem !== 'rate_limited' ? (
          <Button variant="ghost" size="sm" onClick={onChooseModel}>
            {problem === 'model_not_in_plan'
              ? t('换一个模型')
              : problem === 'service_unavailable'
                ? t('切换为自有模型')
                : t('改用自己的密钥')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
