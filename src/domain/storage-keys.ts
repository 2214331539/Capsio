/**
 * Every key the app keeps in the page's localStorage. A shipped name never changes: what people
 * saved under it would be lost. The one rename so far, scientify.* to capsio.*, is carried over
 * by platform/renamed-storage.ts.
 */
export const storageKeys = {
  /** Set once the scientify.* keys have been copied to capsio.*. */
  renamed: 'capsio.renamed',
  /** Set once the notice about the new name has been shown. */
  renamedNoticed: 'capsio.renamed.noticed',

  // Settings
  preferences: 'capsio.preferences.v1',
  errorReports: 'capsio.errorReports',
  update: 'capsio.update',
  device: 'capsio.device',
  signInMethod: 'capsio.sign-in.method',
  tourCenter: 'capsio.tour.center.v1',
  tourProject: 'capsio.tour.project.v2',

  // Window layout: tabs, panels and where each page was left, per kind of window.
  ui: 'capsio.ui.v2',
  uiOf: (windowMode: string) => `capsio.ui.v2.${windowMode}`,
  uiBefore: 'capsio.ui.v1',
  homeDismissed: 'capsio.home.dismissed',

  // Projects
  projectsOpened: 'capsio.projects.opened',
  projectsSort: 'capsio.projects.sort',
  projectsView: 'capsio.projects.view',
  cloudCache: 'capsio.cloud.cache',
  cloudSeen: 'capsio.cloud.seen',

  // Literature and the reader
  library: (project: string) => `capsio.library.${project}`,
  /** The page a paper was left on, shared by the reader and the library list. */
  readerPage: (paper: string) => `capsio.reader.${paper}`,
  readerMode: 'capsio.reader.mode',
  readerScrollSync: 'capsio.reader.scrollSync',
  readerTint: 'capsio.reader.tint',
  pdfOutline: (fingerprint: string) => `capsio.pdf-outline.v1.${fingerprint}`,
  recommendationsHinted: 'capsio.recommendations.hinted',

  // Documents and writing
  docs: (project: string) => `capsio.docs.${project}`,
  docsDock: (project: string) => `capsio.docs.dock.${project}`,
  docsZoom: 'capsio.docs.zoom',
  manuscript: (project: string) => `capsio.writing.manuscript.${project}`,
  writingLayout: 'capsio.writing.layout',

  // Experiments and remote hosts
  codeWorktrees: 'capsio.code.worktrees.v1',
  codeExperiments: 'capsio.code.experiments.v1',
  experimentsPanelHeight: 'capsio.experiments.panelHeight',
  remoteRecent: 'capsio.remote.recent',
  remotePanelHeight: 'capsio.remote.panelHeight',

  // The browser preview, which keeps its workspace here instead of on disk.
  previewWorkspace: 'capsio.mvp.preview.workspace.v1',
  previewFiles: 'capsio.mvp.preview.files.v1',
} as const;
