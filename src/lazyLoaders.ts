/**
 * Screens and dialogs the user does not need for the first paint are split into
 * their own chunks. They are prefetched when the browser is idle, so opening one
 * later is instant, but the first screen stays small.
 */
export const loaders = {
  settings: () => import('./components/settings/SettingsPanel'),
  search: () => import('./components/search/SearchPalette'),
  fileDetail: () => import('./components/knowledge/FileDetailDialog'),
  filePicker: () => import('./components/knowledge/FilePickerDialog'),
  files: () => import('./components/knowledge/FilesView'),
  pdf: () => import('./components/documents/PdfTool'),
  study: () => import('./components/study/StudyView'),
  memoryView: () => import('./components/memory/MemoryView'),
  memoryEditor: () => import('./components/memory/MemoryEditor'),
  project: () => import('./components/projects/ProjectView'),
  projectDialog: () => import('./components/projects/ProjectDialog'),
  liveVoice: () => import('./components/chat/LiveVoice'),
};

/**
 * Only prefetch the small overlays that are commonly opened from the chat shell.
 * Heavy feature views (PDF, Study, Files, Projects, Memory, Live Voice) stay
 * on-demand; eagerly warming every route defeats their code-splitting.
 */
const PREFETCH_KEYS = ['settings', 'search'] as const;

export function prefetchLazyViews(): void {
  const run = () => {
    for (const key of PREFETCH_KEYS) void loaders[key]().catch(() => {});
  };
  const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
  if (idle) idle(run, { timeout: 4000 }); else window.setTimeout(run, 2000);
}
