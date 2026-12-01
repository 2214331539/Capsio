// A run configuration: the program, its arguments and the folder it runs in.
import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button, Input, Textarea } from '../../components/primitives';
import { Modal } from '../../components/Modal';
import { toastUndo } from '../../components/feedback';
import type { Project, Workspace } from '../../domain/workspace';
import { t, translateError } from '../../i18n';
import { configurationsOf, parseArguments, type RunConfiguration } from '../../stores/executions';
import { errorMessage } from '../../domain/errors';
import { useWorkspaceStore } from '../../stores/context';

export function ConfigurationForm({
  project,
  experimentId,
  initial,
  onClose,
  onSaved,
}: {
  project: Project;
  experimentId?: string;
  initial?: RunConfiguration;
  onClose(): void;
  onSaved(id: string): void;
}) {
  const store = useWorkspaceStore();
  const [name, setName] = useState(initial?.name || '');
  const [executable, setExecutable] = useState(initial?.executable || 'python');
  const [args, setArgs] = useState(JSON.stringify(initial?.args || [], null, 2));
  const [cwd, setCwd] = useState(initial?.cwd || '.');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const source = 'run-config:' + project.id + ':' + (experimentId ?? 'legacy');
  useEffect(() => {
    store.getState().setDirtySource(source, dirty);
    return () => store.getState().setDirtySource(source, false);
  }, [store, source, dirty]);
  async function save() {
    try {
      const parsed = parseArguments(args);
      if (!name.trim() || !executable.trim()) throw new Error(t('请输入名称和可执行程序。'));
      setSaving(true);
      const id = initial?.id || crypto.randomUUID();
      const result = await store.getState().update((d) => {
        const p = d.projects.find((p) => p.id === project.id);
        if (!p) throw new Error(t('项目不存在'));
        const owner = experimentId
          ? d.experiments?.find((e) => e.id === experimentId && e.project === project.id)
          : p;
        if (!owner) throw new Error(t('实验不存在。'));
        const list = configurationsOf(owner.runConfigurations);
        owner.runConfigurations = [
          ...list.filter((c) => c.id !== id),
          {
            id,
            name: name.trim(),
            executable: executable.trim(),
            args: parsed,
            cwd: cwd.trim() || '.',
          },
        ];
      });
      if (result) onSaved(id);
      else setError(store.getState().error || t('保存失败'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal
      title={t(initial ? '编辑运行配置' : '新建运行配置')}
      onClose={onClose}
      dirty={dirty}
      busy={saving}
    >
      <form
        className="sf-experiment-config-form"
        onChange={() => setDirty(true)}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={saving}>
          <label>
            {t('配置名称')}
            <Input autoFocus required value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            {t('可执行程序')}
            <Input
              required
              value={executable}
              onChange={(e) => setExecutable(e.target.value)}
              placeholder="python / .venv/Scripts/python.exe"
            />
          </label>
          <label>
            {t('参数（JSON 数组）')}
            <Textarea
              rows={4}
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              placeholder={'["src/train.py", "--seed", "42"]'}
            />
          </label>
          <label>
            {t('工作目录（相对项目根目录）')}
            <Input value={cwd} onChange={(e) => setCwd(e.target.value)} />
          </label>
        </fieldset>
        {error && <p role="alert">{translateError(error)}</p>}
        <footer>
          {initial && (
            <>
              <Button
                type="button"
                disabled={saving}
                onClick={async () => {
                  // Run records stay, so the configuration can simply be put back where it was.
                  const owner = (d: Workspace) =>
                    experimentId
                      ? d.experiments?.find(
                          (e) => e.id === experimentId && e.project === project.id,
                        )
                      : d.projects.find((p) => p.id === project.id);
                  const position = configurationsOf(
                    owner(store.getState().data!)?.runConfigurations,
                  ).findIndex((c) => c.id === initial.id);
                  setSaving(true);
                  try {
                    const ok = await store.getState().update((d) => {
                      const p = owner(d);
                      if (p)
                        p.runConfigurations = configurationsOf(p.runConfigurations).filter(
                          (c) => c.id !== initial.id,
                        );
                    });
                    if (ok) {
                      onClose();
                      toastUndo(t('已删除运行配置“{name}”', { name: initial.name }), async () => {
                        await store.getState().update((d) => {
                          const p = owner(d);
                          if (!p) return;
                          const list = configurationsOf(p.runConfigurations);
                          if (list.some((c) => c.id === initial.id)) return;
                          list.splice(Math.max(0, Math.min(position, list.length)), 0, initial);
                          p.runConfigurations = list;
                        });
                      });
                    } else setError(store.getState().error || t('保存失败'));
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                <Trash2 size={14} />
                {t('删除配置')}
              </Button>
            </>
          )}
          <span className="spacer" />
          <Button type="button" disabled={saving} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {t(saving ? '保存中…' : '保存配置')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
