// The writing page's dialogs: a new manuscript, an added folder, the manuscript's settings, an
// Overleaf import and a source export.
import { useEffect, useMemo, useState } from 'react';
import { FileArchive, FileText, LoaderCircle } from 'lucide-react';
import { Button, Dropdown, Input } from '../../components/primitives';
import { Modal } from '../../components/Modal';
import type { Project } from '../../domain/workspace';
import type { ResearchBackend } from '../../platform/research';
import type { Engine, TexStatus } from '../../platform/writing';
import { t, translateError } from '../../i18n';
import { errorMessage } from '../../domain/errors';
import { dependencies, detectCompiler, isArtifact, isMainDocument } from './latex';
import {
  compilerLabel,
  TEMPLATES,
  type Compiler,
  type Manuscript,
  type Template,
} from './manuscripts';

export function NewManuscript({
  onClose,
  onCreate,
}: {
  onClose(): void;
  onCreate(name: string, template: Template): Promise<void>;
}) {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState(TEMPLATES[1]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={t('新建稿件')} onClose={onClose} busy={busy} dirty={!!name}>
      <form
        className="sf-experiment-config-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!name.trim()) return;
          setBusy(true);
          setError('');
          try {
            await onCreate(name.trim(), template);
          } catch (reason) {
            setError(errorMessage(reason));
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          <label>
            {t('名称')}
            <Input
              autoFocus
              required
              value={name}
              placeholder="NeurIPS 2026"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <div className="sf-writing-templates" role="radiogroup" aria-label={t('模板')}>
            {TEMPLATES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={item.id === template.id}
                className="sf-writing-template"
                onClick={() => setTemplate(item)}
              >
                <span className="sf-writing-template-page" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <strong>{t(item.label)}</strong>
                <small>{t(item.description)}</small>
              </button>
            ))}
          </div>
        </fieldset>
        {error ? <p role="alert">{translateError(error)}</p> : null}
        <footer>
          <span className="spacer" />
          <Button type="button" disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
            {t(busy ? '正在创建…' : '创建')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

/** Picks a main .tex file already in the project; its folder becomes the manuscript. */
export function AddFolder({
  backend,
  project,
  taken,
  onClose,
  onAdd,
}: {
  backend: ResearchBackend;
  project: Project;
  taken: Manuscript[];
  onClose(): void;
  onAdd(manuscript: Manuscript): Promise<void>;
}) {
  const [mains, setMains] = useState<{ path: string; compiler: Compiler }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    void (async () => {
      const tex = (await backend.listFiles(project.id)).filter(
        (file) => file.kind === 'file' && /\.tex$/i.test(file.path),
      );
      const found: { path: string; compiler: Compiler }[] = [];
      for (const file of tex.slice(0, 400)) {
        const text = await backend
          .readFile(project.id, file.path)
          .then((item) => item.content)
          .catch(() => '');
        if (isMainDocument(text)) found.push({ path: file.path, compiler: detectCompiler(text) });
      }
      if (alive) setMains(found);
    })().catch((reason) => {
      if (alive) setError(errorMessage(reason));
    });
    return () => {
      alive = false;
    };
  }, [backend, project.id]);
  return (
    <Modal title={t('使用项目里的 LaTeX 文件夹')} onClose={onClose}>
      <div className="sf-writing-pick">
        {error ? <p role="alert">{translateError(error)}</p> : null}
        {mains === null ? <p>{t('正在查找主文档…')}</p> : null}
        {mains?.length === 0 ? (
          <p>{t('项目里没有找到包含 \\documentclass 的 .tex 文件。')}</p>
        ) : null}
        {mains?.map(({ path, compiler }) => {
          const folder = path.split('/').slice(0, -1).join('/');
          const used = taken.some((item) => item.folder === folder);
          return (
            <Button
              key={path}
              variant="ghost"
              disabled={used}
              onClick={() =>
                void onAdd({
                  id: crypto.randomUUID(),
                  name: folder.split('/').at(-1) || project.name,
                  folder,
                  main: path.split('/').at(-1)!,
                  compiler,
                  engine: 'auto',
                  autoCompile: true,
                  writePdf: false,
                }).catch((reason) => setError(errorMessage(reason)))
              }
            >
              <FileText size={14} />
              <span>{path}</span>
              {used ? <small>{t('已在写作中')}</small> : null}
            </Button>
          );
        })}
      </div>
    </Modal>
  );
}

export function Settings({
  manuscript,
  texFiles,
  tex,
  readOnly,
  onClose,
  onSave,
}: {
  manuscript: Manuscript;
  texFiles: string[];
  tex: TexStatus | null;
  readOnly: boolean;
  onClose(): void;
  onSave(next: Manuscript): Promise<void>;
}) {
  const [next, setNext] = useState(manuscript);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty = JSON.stringify(next) !== JSON.stringify(manuscript);
  return (
    <Modal title={t('编译设置')} onClose={onClose} busy={busy} dirty={dirty}>
      <form
        className="sf-experiment-config-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          try {
            await onSave({ ...next, name: next.name.trim() || manuscript.name });
          } catch (reason) {
            setError(errorMessage(reason));
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy || readOnly}>
          <label>
            {t('名称')}
            <Input
              value={next.name}
              onChange={(event) => setNext({ ...next, name: event.target.value })}
            />
          </label>
          <label>
            {t('编译器')}
            <Dropdown
              value={next.compiler}
              onChange={(event) => setNext({ ...next, compiler: event.target.value as Compiler })}
            >
              {(['pdflatex', 'xelatex', 'lualatex'] as Compiler[]).map((value) => (
                <option key={value} value={value}>
                  {compilerLabel(value)}
                </option>
              ))}
            </Dropdown>
          </label>
          <label>
            {t('TeX 环境')}
            <Dropdown
              value={next.engine}
              onChange={(event) => setNext({ ...next, engine: event.target.value as Engine })}
            >
              <option value="auto">{t('自动（有本机 TeX 时用本机）')}</option>
              <option value="builtin">
                {t('内置引擎 Tectonic {version}（XeTeX）', { version: tex?.builtin ?? '' })}
              </option>
              <option value="local">
                {tex?.local
                  ? t('本机 {name}', { name: tex.local.distribution })
                  : t('本机 TeX（没有找到）')}
              </option>
            </Dropdown>
          </label>
          <label>
            {t('主文档')}
            <Dropdown
              value={next.main}
              onChange={(event) => setNext({ ...next, main: event.target.value })}
            >
              {[...new Set([next.main, ...texFiles])].map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </Dropdown>
          </label>
          <label className="sf-writing-check">
            <input
              type="checkbox"
              checked={next.autoCompile}
              onChange={(event) => setNext({ ...next, autoCompile: event.target.checked })}
            />
            {t('保存时自动编译')}
          </label>
          <label className="sf-writing-check">
            <input
              type="checkbox"
              checked={next.writePdf}
              onChange={(event) => setNext({ ...next, writePdf: event.target.checked })}
            />
            {t('把 PDF 写回稿件文件夹')}
          </label>
        </fieldset>
        {error ? <p role="alert">{translateError(error)}</p> : null}
        <footer>
          <span className="spacer" />
          <Button type="button" disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || readOnly || !dirty}>
            {t('保存')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

/** Overleaf projects come in as their downloaded source zip, or by Git for paid accounts. */
export function OverleafImport({
  onClose,
  onZip,
  onClone,
}: {
  onClose(): void;
  onZip(): void;
  onClone(url: string, name: string, token: string): Promise<void>;
}) {
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={t('从 Overleaf 导入')} onClose={onClose} busy={busy} dirty={!!(url || token)}>
      <form
        className="sf-experiment-config-form sf-writing-import"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!url.trim() || !name.trim()) return;
          setBusy(true);
          setError('');
          try {
            await onClone(url.trim(), name.trim(), token.trim());
          } catch (reason) {
            setError(errorMessage(reason));
            setBusy(false);
          }
        }}
      >
        <section>
          <h3>{t('下载的源码包')}</h3>
          <Button type="button" disabled={busy} onClick={onZip}>
            <FileArchive size={14} />
            {t('选择 zip…')}
          </Button>
        </section>
        <section>
          <h3>{t('Git 克隆')}</h3>
          <fieldset disabled={busy}>
            <label>
              {t('Git 地址')}
              <Input
                required
                value={url}
                placeholder="https://git.overleaf.com/…"
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            <label>
              {t('Git 令牌')}
              <Input
                type="password"
                autoComplete="off"
                value={token}
                placeholder="olp_…"
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
            <label>
              {t('名称')}
              <Input
                required
                value={name}
                placeholder="NeurIPS 2026"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
          </fieldset>
        </section>
        {error ? <p role="alert">{translateError(error)}</p> : null}
        <footer>
          <span className="spacer" />
          <Button type="button" disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !url.trim() || !name.trim()}>
            {busy ? <LoaderCircle size={14} className="sf-ai-spinner" /> : null}
            {t(busy ? '正在克隆…' : '克隆')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

/** Picks what goes into a source package: what the main document uses is checked. */
export function ExportSource({
  main,
  paths,
  texts,
  onClose,
  onExport,
}: {
  main: string;
  paths: string[];
  texts: Map<string, string>;
  onClose(): void;
  onExport(files: string[], bbl: boolean): Promise<void>;
}) {
  const files = useMemo(() => paths.filter((path) => !isArtifact(path)).sort(), [paths]);
  const used = useMemo(() => dependencies(main, texts, files), [main, texts, files]);
  const [chosen, setChosen] = useState(() => new Set(used));
  // The file list may still be loading when the dialog opens.
  const usedKey = [...used].join('\n');
  useEffect(() => setChosen(new Set(usedKey ? usedKey.split('\n') : [])), [usedKey]);
  const [bbl, setBbl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cites = [...used].some((path) => /\.bib$/i.test(path));
  const row = (path: string) => (
    <label key={path} className="sf-writing-check">
      <input
        type="checkbox"
        checked={chosen.has(path)}
        onChange={(event) => {
          const next = new Set(chosen);
          if (event.target.checked) next.add(path);
          else next.delete(path);
          setChosen(next);
        }}
      />
      <span>{path}</span>
    </label>
  );
  const unused = files.filter((path) => !used.has(path));
  return (
    <Modal title={t('导出源码包')} onClose={onClose} busy={busy}>
      <form
        className="sf-experiment-config-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onExport(
              files.filter((path) => chosen.has(path)),
              bbl,
            );
          } catch (reason) {
            setError(errorMessage(reason));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="sf-writing-export">
          <h3>
            {t('用到的文件')} <span>{used.size}</span>
          </h3>
          {files.filter((path) => used.has(path)).map(row)}
          {unused.length ? (
            <details>
              <summary>
                {t('没用到的文件')} <span>{unused.length}</span>
              </summary>
              {unused.map(row)}
            </details>
          ) : null}
        </div>
        {cites ? (
          <label className="sf-writing-check">
            <input
              type="checkbox"
              checked={bbl}
              onChange={(event) => setBbl(event.target.checked)}
            />
            {t('附上编译生成的 .bbl（arXiv 需要）')}
          </label>
        ) : null}
        {error ? <p role="alert">{translateError(error)}</p> : null}
        <footer>
          <span className="sf-writing-count">
            {t('{count} 个文件', { count: chosen.size + (bbl ? 1 : 0) })}
          </span>
          <span className="spacer" />
          <Button type="button" disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !chosen.size}>
            {t('导出…')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
