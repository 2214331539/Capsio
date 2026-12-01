import { t, translateError } from '../../i18n';
import { Button } from '../../components/primitives';
import { useWorkspaceStore } from '../../stores/context';
import { restartApp, useDataLocation } from '../../stores/data-location';

export { restartApp, useDataLocation } from '../../stores/data-location';

/** The data section's location rows in settings. */
export function DataLocationRows() {
  const store = useWorkspaceStore();
  const data = useDataLocation(store);
  return (
    <>
      <label>
        {t('当前目录')}
        <code className="data-path">{data.directory || t('尚未载入')}</code>
      </label>
      <section className="setting-row">
        <div>
          <h3>{t('数据存储位置')}</h3>
          <p>
            {t('选择空文件夹。保存并退出应用后，下次启动将迁移数据、托管代码、AI 历史和浏览缓存。')}
          </p>
        </div>
        <Button disabled={data.blocked || !data.ready} onClick={() => void data.change('move')}>
          {t('更改位置')}
        </Button>
      </section>
      <section className="setting-row">
        <div>
          <h3>{t('使用已有数据')}</h3>
          <p>{t('选择另一个安装版本的数据目录，重启后直接使用，不复制。')}</p>
        </div>
        <Button disabled={data.blocked || !data.ready} onClick={() => void data.change('adopt')}>
          {t('选择数据目录')}
        </Button>
      </section>
      {data.next ? (
        <div className="storage-pending" role="status">
          <span>{data.moving ? t('下次启动迁移到') : t('重启后使用')}</span>
          <code className="data-path">{data.next}</code>
          <Button
            disabled={data.blocked}
            variant="ghost"
            onClick={() => void data.change('cancel')}
          >
            {data.moving ? t('取消迁移') : t('取消')}
          </Button>
          <Button disabled={data.blocked} onClick={() => void restartApp()}>
            {t('立即重启')}
          </Button>
        </div>
      ) : null}
      {data.error ? (
        <p role="alert" className="error-text">
          {translateError(data.error)}
        </p>
      ) : null}
    </>
  );
}
