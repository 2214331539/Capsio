import { useEffect, useRef } from 'react';
import { dismissToast, toast, updateToast } from '../../components/feedback';
import { t } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import type { WorkspaceStore } from '../../stores/workspace';
import { bindInterpreter, type EnvironmentTask } from './development';

/**
 * Tracks running Python environment tasks (venv/conda creation, package installation)
 * with a persistent toast per task, and binds newly created interpreters when finished.
 */
export function useEnvironmentToasts({
  store,
  tasks,
  onError,
}: {
  store: WorkspaceStore;
  tasks: EnvironmentTask[];
  onError(message: string): void;
}) {
  const preparing = useRef(new Set<string>());
  const taskToasts = useRef(new Map<string, number>());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  function announce(task: EnvironmentTask) {
    if (['venv', 'conda'].includes(task.kind)) preparing.current.add(task.id);
    taskToasts.current.set(
      task.id,
      toast(
        task.kind === 'venv'
          ? t('正在创建虚拟环境…')
          : task.kind === 'conda'
            ? t('正在创建 Conda 环境…')
            : t('正在安装依赖…'),
        { duration: Infinity },
      ),
    );
  }

  useEffect(() => {
    for (const task of tasks) {
      const message = taskToasts.current.get(task.id);
      if (message !== undefined && task.status !== 'running') {
        taskToasts.current.delete(task.id);
        const setup = ['venv', 'conda'].includes(task.kind);
        if (task.status === 'completed')
          updateToast(message, {
            message: setup ? t('环境已创建') : t('依赖已安装'),
            tone: 'success',
            duration: undefined,
          });
        else if (task.status === 'failed')
          updateToast(message, {
            message: setup ? t('环境创建失败') : t('依赖安装失败'),
            tone: 'error',
            duration: undefined,
          });
        else dismissToast(message);
      }
      if (!preparing.current.has(task.id) || task.status === 'running') continue;
      preparing.current.delete(task.id);
      if (task.status === 'completed' && task.environment)
        void bindInterpreter(store, task.experimentId, task.environment).catch((reason) =>
          onErrorRef.current(errorMessage(reason)),
        );
      else if (task.status !== 'completed') onErrorRef.current(task.error || t('创建环境失败。'));
    }
  }, [tasks, store]);

  return { announce };
}
