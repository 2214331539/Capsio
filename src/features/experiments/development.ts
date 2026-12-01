import { confirmAction } from '../../components/prompts';
import { t } from '../../i18n';
import { developmentApi, developmentStore, type TerminalInfo } from '../../stores/development';

export {
  bindInterpreter,
  developmentApi,
  developmentStore,
  endBackgroundTasks,
  useDevelopment,
  useDevelopmentRuntime,
  type EnvironmentTask,
  type Interpreter,
  type TerminalInfo,
} from '../../stores/development';

export async function ensureExecutionTrust(project: string, experiment: string) {
  if (await developmentApi.trust(project, experiment)) return true;
  if (
    !(await confirmAction(
      t('信任此实验目录？终端、Python 和手动运行将使用本机用户权限，可访问本机文件与网络。'),
    ))
  )
    return false;
  return developmentApi.trust(project, experiment, true);
}

export async function openTerminal(
  project: string,
  experiment: string,
  profile: string,
  path?: string,
  args?: string[],
) {
  if (!(await ensureExecutionTrust(project, experiment))) return null;
  const info = await developmentApi.terminal<TerminalInfo>(project, {
    action: 'open',
    experimentId: experiment,
    profile,
    path,
    args,
  });
  developmentStore.setState((data) => ({
    terminals: [...data.terminals.filter((t) => t.id !== info.id), info],
  }));
  return info;
}
