import { type AppEvents, on } from '../platform/events';
import { type BrowserTab, browserCommand, openBrowserSource } from '../platform/browser-pane';
import type { FilePreviewTarget } from '../shell/FilePreview';
import type { WebPreviewTarget } from '../shell/WebPreview';
import type { WorkspaceId } from '../domain/context';
import type { WorkspaceStore } from '../stores/workspace';
import { locateFile } from '../platform/research';
import { t, translateError } from '../i18n';
import { useEffect, useState } from 'react';

/** A web page or project file shown over the current module, closed when the module changes. */
export function usePreviews(
  store: WorkspaceStore,
  projectId: string | undefined,
  workspace: WorkspaceId,
) {
  // Links in AI answers open over the current module; in literature, as its own tab.
  const [preview, setPreview] = useState<WebPreviewTarget | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreviewTarget | null>(null);
  useEffect(() => {
    setPreview(null);
    setFilePreview(null);
  }, [projectId, workspace]);
  // Files named in AI answers (absolute paths) open over the current module too.
  useEffect(() => {
    const open = (detail: AppEvents['capsio-preview-file']) => {
      if (!detail?.projectId || !detail.path) return;
      // Already located (a document attachment): its folder and the path inside it.
      if (detail.root) {
        setPreview(null);
        setFilePreview({ projectId: detail.projectId, root: detail.root, path: detail.path });
        return;
      }
      void locateFile(detail.projectId, detail.path)
        .then((located) => {
          if (!located) {
            store.setState({
              error: t('只能预览项目文件夹里的文件：{path}', { path: detail.path }),
            });
            return;
          }
          setPreview(null);
          setFilePreview({ projectId: detail.projectId, ...located });
        })
        .catch((error) => store.setState({ error: translateError(String(error)) }));
    };
    return on('capsio-preview-file', open);
  }, [store]);
  useEffect(() => {
    const open = (detail: AppEvents['capsio-preview-url']) => {
      if (!detail?.projectId || !detail.url) return;
      if (workspace === 'literature' || detail.projectId !== projectId) {
        void openBrowserSource(detail.projectId, detail.url).catch((error) =>
          store.setState({ error: translateError(String(error)) }),
        );
        return;
      }
      void browserCommand<BrowserTab>({
        op: 'openUrl',
        project_id: detail.projectId,
        address: detail.url,
        // No tab strip over the center: links asking for a new window open in place.
        preview: true,
      })
        .then((tab) => {
          setFilePreview(null);
          setPreview({ projectId: detail.projectId, tabId: tab.id, url: detail.url });
        })
        .catch((error) => store.setState({ error: translateError(String(error)) }));
    };
    return on('capsio-preview-url', open);
  }, [projectId, workspace, store]);
  return { preview, setPreview, filePreview, setFilePreview };
}
