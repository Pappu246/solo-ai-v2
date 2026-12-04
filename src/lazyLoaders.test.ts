import { afterEach, describe, expect, it, vi } from 'vitest';
import { loaders, prefetchLazyViews } from './lazyLoaders';

const resolvedLoader = () => Promise.resolve({}) as never;
const originalIdleDescriptor = Object.getOwnPropertyDescriptor(window, 'requestIdleCallback');

describe('prefetchLazyViews', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalIdleDescriptor) {
      Object.defineProperty(window, 'requestIdleCallback', originalIdleDescriptor);
    } else {
      Reflect.deleteProperty(window, 'requestIdleCallback');
    }
  });

  it('prefetches only lightweight overlays when the browser is idle', () => {
    let runWhenIdle: (() => void) | undefined;
    Object.defineProperty(window, 'requestIdleCallback', {
      configurable: true,
      value: (callback: () => void) => { runWhenIdle = callback; },
    });

    const settings = vi.spyOn(loaders, 'settings').mockImplementation(resolvedLoader);
    const search = vi.spyOn(loaders, 'search').mockImplementation(resolvedLoader);
    const fileDetail = vi.spyOn(loaders, 'fileDetail').mockImplementation(resolvedLoader);
    const filePicker = vi.spyOn(loaders, 'filePicker').mockImplementation(resolvedLoader);
    const files = vi.spyOn(loaders, 'files').mockImplementation(resolvedLoader);
    const pdf = vi.spyOn(loaders, 'pdf').mockImplementation(resolvedLoader);
    const study = vi.spyOn(loaders, 'study').mockImplementation(resolvedLoader);
    const memoryView = vi.spyOn(loaders, 'memoryView').mockImplementation(resolvedLoader);
    const memoryEditor = vi.spyOn(loaders, 'memoryEditor').mockImplementation(resolvedLoader);
    const project = vi.spyOn(loaders, 'project').mockImplementation(resolvedLoader);
    const projectDialog = vi.spyOn(loaders, 'projectDialog').mockImplementation(resolvedLoader);
    const liveVoice = vi.spyOn(loaders, 'liveVoice').mockImplementation(resolvedLoader);

    prefetchLazyViews();

    expect(settings).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(runWhenIdle).toBeTypeOf('function');

    runWhenIdle?.();

    expect(settings).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    for (const loader of [
      fileDetail, filePicker, files, pdf, study, memoryView, memoryEditor,
      project, projectDialog, liveVoice,
    ]) {
      expect(loader).not.toHaveBeenCalled();
    }
  });
});
