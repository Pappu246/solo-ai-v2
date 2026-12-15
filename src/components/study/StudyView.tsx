import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, BookOpen, Brain, Copy, ExternalLink, FileText, FileUp, HelpCircle, History, PlayCircle,
  RefreshCw, RotateCcw, Search, Sparkles, Trash2, Upload, ClipboardPaste,
} from 'lucide-react';
import { Button, useToast } from '../ui';
import { cn } from '../../lib/cn';
import { useLanguage, useT } from '../../lib/i18n';
import { copyRich } from '../../lib/clipboard';
import {
  describeLink, findStudyEntry, forgetStudyEntry, hashText, loadStudyCache, parseVideoId,
  MANUAL_IMPORT_HINT, rememberStudyEntry, StudyError, studyCacheKey, studyProtocol, watchUrl, type StudyProtocol,
} from '../../lib/study/study';
import { regenerateChunks, runStudy } from '../../lib/study/pipeline';
import { normalizeText } from '../../lib/study/merge';
import { studyNotesMarkdown, displayMath } from '../../lib/study/pdfContract';
import type { StudyEntry, StudyProgress, StudySection } from '../../lib/study/types';
import {
  CoverageBadge, Empty, FlashcardDeck, Markdown, ProgressPanel, Provenance, QuizCard, Timestamp,
} from './StudyParts';

type Tab = 'notes' | 'quiz' | 'flashcards';
type NotesLanguage = 'English' | 'Hindi';
type Mode = 'link' | 'manual';

const TAB_ICONS: Record<Tab, typeof FileText> = { notes: FileText, quiz: HelpCircle, flashcards: Brain };
const SUBTITLE_ACCEPT = '.srt,.vtt,.txt,.sbv,text/plain,text/vtt';
const MAX_IMPORT_BYTES = 2_000_000;

interface ErrorState {
  message: string;
  retryable: boolean;
  manualFallback: boolean;
  code?: string;
}

function toErrorState(error: unknown, tr: (s: string) => string): ErrorState {
  if (error instanceof StudyError) {
    return { message: error.message, retryable: error.retryable, manualFallback: error.fallback === 'manual_transcript', code: error.code };
  }
  return { message: error instanceof Error && error.message ? error.message : tr('The study notes could not be generated. Please try again.'), retryable: true, manualFallback: false };
}

function matches(query: string, ...texts: (string | null | undefined)[]): boolean {
  if (!query) return true;
  return texts.some((t) => t && normalizeText(t).includes(query));
}

function sectionMarkdown(s: StudySection): string {
  if (s.body) return s.body;
  return s.points.map((p) => `- ${p}`).join('\n');
}

/** The Study view: YouTube link or imported transcript → full-coverage notes, quiz, flashcards. */
export function StudyView({ userId }: { userId: string | null }) {
  const tr = useT();
  const appLanguage = useLanguage();
  const { toast } = useToast();
  const [mode, setMode] = useState<Mode>('link');
  const [linkInput, setUrl] = useState('');
  const [manualText, setManualText] = useState('');
  const [manualName, setManualName] = useState<string | undefined>();
  const [manualTitle, setManualTitle] = useState('');
  const [notesLanguageState, setNotesLanguage] = useState<NotesLanguage>(appLanguage === 'hi' ? 'Hindi' : 'English');
  const [progress, setProgress] = useState<StudyProgress | null>(null);
  const [error, setError] = useState<ErrorState | null>(null);
  const [entry, setEntry] = useState<StudyEntry | null>(null);
  const [fromHistory, setFromHistory] = useState(false);
  const [tab, setTab] = useState<Tab>('notes');
  const [history, setHistory] = useState<StudyEntry[]>([]);
  const [answered, setAnswered] = useState<Record<number, number>>({});
  const [query, setQuery] = useState('');
  const [regenerating, setRegenerating] = useState<string | null>(null);
  /** Which study service this environment runs (0 = not known yet). */
  const [backend, setBackend] = useState<StudyProtocol>(0);
  const abortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { setHistory(loadStudyCache(userId)); setEntry(null); setFromHistory(false); setAnswered({}); }, [userId]);
  // Notes language follows the app language whenever the app language changes.
  useEffect(() => { setNotesLanguage(appLanguage === 'hi' ? 'Hindi' : 'English'); }, [appLanguage]);
  useEffect(() => () => abortRef.current?.abort(), []);
  // Leave import mode if the service turns out not to support it.
  useEffect(() => { if (backend !== 2) setMode('link'); }, [backend]);
  // Detect the deployed service up front so an environment on the legacy backend says so before any run.
  useEffect(() => {
    let active = true;
    studyProtocol().then((p) => { if (active && p) setBackend(p); }).catch(() => {});
    return () => { active = false; };
  }, []);

  const busy = progress !== null;
  /** Any operation in flight (a run or a regeneration): inputs and history are locked so results cannot land out of order. */
  const locked = busy || regenerating !== null;
  const legacyBackend = backend === 1;
  /**
   * Transcript import is offered only when the service is confirmed to support it (protocol 2).
   * The legacy v1 service rejects imports, and an unknown service cannot be promised to accept them.
   */
  const importAvailable = backend === 2;
  const linkKind = useMemo(() => describeLink(linkInput), [linkInput]);

  const show = useCallback((next: StudyEntry, cached: boolean) => {
    setEntry(next);
    setFromHistory(cached);
    setAnswered({});
    setQuery('');
    setTab(next.guide.sections.length ? 'notes' : next.guide.quiz.length ? 'quiz' : 'flashcards');
  }, []);

  const generate = async (opts: { force?: boolean; url?: string; language?: NotesLanguage; mode?: Mode } = {}) => {
    if (locked) return;
    const manual = (opts.mode ?? mode) === 'manual';
    const url = opts.url ?? linkInput;
    const notesLanguage = opts.language ?? notesLanguageState;
    const videoId = parseVideoId(url);
    if (!manual && !videoId) {
      setError({ message: tr('Paste a valid YouTube link or video id.'), retryable: false, manualFallback: false, code: 'invalid_url' });
      inputRef.current?.focus();
      return;
    }
    if (manual && !manualText.trim()) {
      setError({ message: tr('Paste a transcript or choose a subtitle file first.'), retryable: false, manualFallback: false, code: 'import_empty' });
      return;
    }
    const key = studyCacheKey(manual ? hashText(manualText) : videoId!, notesLanguage);
    const cached = !opts.force ? findStudyEntry(userId, key) : null;
    if (cached) {
      setError(null);
      show(cached, true);
      setHistory(rememberStudyEntry(userId, { ...cached, updatedAt: cached.updatedAt }));
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setEntry(null);
    setProgress({ phase: 'transcript', totalChunks: 0, doneChunks: 0, failedChunks: 0, chunks: [] });
    try {
      const result = await runStudy({
        url: manual ? (videoId ? url : undefined) : url,
        manual: manual ? { text: manualText, filename: manualName, title: manualTitle.trim() || undefined } : undefined,
        language: notesLanguage,
        onProgress: setProgress,
        signal: controller.signal,
        onProtocol: setBackend,
      });
      setHistory(rememberStudyEntry(userId, result));
      show(result, false);
      if (result.coverage.source === 'legacy') setBackend(1);
      toast({
        title: result.coverage.status === 'complete'
          ? tr('Study notes ready — full transcript covered')
          : result.coverage.status === 'unverified'
            ? tr('Study notes ready — coverage could not be verified')
            : tr('Study notes ready — some parts are missing'),
        tone: result.coverage.status === 'complete' ? 'success' : 'info',
      });
    } catch (e) {
      if (controller.signal.aborted) {
        toast({ title: tr('Cancelled'), tone: 'info' });
      } else {
        setError(toErrorState(e, tr));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setProgress(null);
    }
  };

  const regenerate = async (chunkIndexes: number[], label: string) => {
    if (!entry || locked) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRegenerating(label);
    try {
      const next = await regenerateChunks({ entry, chunkIndexes, signal: controller.signal });
      setHistory(rememberStudyEntry(userId, next));
      // Only replace what is on screen if it is still the entry that was regenerated.
      setEntry((current) => (current && current.key === entry.key && current.createdAt === entry.createdAt ? next : current));
      toast({ title: label === 'missing' ? tr('Missing parts processed') : tr('Section regenerated'), tone: 'success' });
    } catch (e) {
      if (!controller.signal.aborted) toast({ title: toErrorState(e, tr).message, tone: 'error' });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setRegenerating(null);
    }
  };

  const cancel = () => abortRef.current?.abort();

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      toast({ title: tr('That transcript is too large to import.'), tone: 'error' });
      return;
    }
    const text = await file.text();
    setManualText(text);
    setManualName(file.name);
    if (!manualTitle) setManualTitle(file.name.replace(/\.[^.]+$/, ''));
  };

  const copyNotes = async () => {
    if (!entry) return;
    const ok = await copyRich(studyNotesMarkdown(entry, tr), null);
    toast({ title: ok ? tr('Notes copied as Markdown') : tr('Could not copy the notes.'), tone: ok ? 'success' : 'error' });
  };

  const removeEntry = (key: string) => {
    setHistory(forgetStudyEntry(userId, key));
    if (entry?.key === key) setEntry(null);
  };

  const switchToManual = () => {
    setMode('manual');
    setError(null);
  };

  const q = normalizeText(query);
  const g = entry?.guide;
  const visibleSections = useMemo(
    () => (g ? g.sections.filter((s) => matches(q, s.heading, s.body, s.explanation, ...s.points, ...s.examples)) : []),
    [g, q],
  );
  const visibleDefinitions = g ? g.definitions.filter((d) => matches(q, d.term, d.definition)) : [];
  const visibleConcepts = g ? g.keyConcepts.filter((c) => matches(q, c.text)) : [];
  const visibleFacts = g ? g.facts.filter((f) => matches(q, f.text)) : [];
  const visibleFormulas = g ? g.formulas.filter((f) => matches(q, f.latex, f.meaning)) : [];
  const visibleSummary = g ? g.revisionSummary.filter((r) => matches(q, r)) : [];
  const matchCount = visibleSections.length + visibleDefinitions.length + visibleConcepts.length + visibleFacts.length + visibleFormulas.length + visibleSummary.length;
  const videoId = entry?.videoId ?? null;
  const ts = (s: number | null | undefined) => (entry?.coverage.timed === false ? null : s);
  const canRegenerate = Boolean(entry && entry.coverage.source !== 'legacy' && entry.chunks.length);
  const failedIndexes = entry ? entry.chunks.filter((c) => c.status !== 'done').map((c) => c.index) : [];
  /** Offer import as the recovery only when the server suggested it AND the service is confirmed to support it. */
  const offerImport = Boolean(error?.manualFallback && importAvailable && mode === 'link');
  const correct = g ? Object.entries(answered).filter(([i, pick]) => g.quiz[Number(i)]?.answerIndex === pick).length : 0;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-5 pt-4 pb-3 border-b border-border">
        <div className="flex items-center gap-2">
          <BookOpen className="w-4 h-4 text-accent" />
          <h1 className="text-base font-semibold">{tr('Study')}</h1>
        </div>
        <p className="text-xs text-fg-subtle mt-1">
          {legacyBackend
            ? tr('Paste a YouTube link — Solo builds notes, a quiz and flashcards with timestamps.')
            : tr('Paste a YouTube link — Solo reads the whole transcript and builds notes, a quiz and flashcards with timestamps.')}
        </p>
        {legacyBackend && (
          <p role="note" data-testid="study-legacy-backend"
            className="mt-2 flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-100">
            <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>{tr('This environment runs the older study service. Notes come from a single request that may read only part of the transcript, so coverage is shown as not verified. Transcript import and section regeneration need the updated service.')}</span>
          </p>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
        {/* Input card */}
        <form onSubmit={(e) => { e.preventDefault(); void generate(); }} className="rounded-lg border border-border bg-surface p-4 space-y-3" data-testid="study-form">
          {importAvailable && (
          <div className="flex flex-wrap items-center gap-1 rounded-md bg-surface-2 p-0.5 w-fit" role="tablist">
            {(['link', 'manual'] as Mode[]).map((m) => (
              <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)} disabled={locked}
                className={cn('inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium', mode === m ? 'bg-surface text-fg shadow-sm' : 'text-fg-muted hover:text-fg')}>
                {m === 'link' ? <PlayCircle className="w-3.5 h-3.5" /> : <ClipboardPaste className="w-3.5 h-3.5" />}
                {m === 'link' ? tr('YouTube link') : tr('Paste transcript / subtitles')}
              </button>
            ))}
          </div>
          )}

          {mode === 'link' || !importAvailable ? (
            <label className="block">
              <span className="sr-only">{tr('YouTube link')}</span>
              <input ref={inputRef} value={linkInput} onChange={(e) => setUrl(e.target.value)} disabled={locked} data-testid="study-url"
                placeholder={tr('https://youtube.com/watch?v=… , youtu.be/… , /shorts/… or a video id')}
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40" />
              {linkInput.trim() && (
                <span className={cn('mt-1 block text-[11px]', linkKind ? 'text-fg-subtle' : 'text-danger')}>
                  {linkKind ? `${tr('Detected')}: ${tr(linkKind === 'shorts' ? 'Shorts link' : linkKind === 'short-link' ? 'youtu.be link' : linkKind === 'embed' ? 'Embed link' : linkKind === 'live' ? 'Live link' : linkKind === 'id' ? 'Video id' : 'Watch link')}` : tr('This does not look like a YouTube link.')}
                </span>
              )}
            </label>
          ) : (
            <div className="space-y-2" data-testid="study-manual">
              <p className="text-xs text-fg-subtle">{tr('Use this when a video has no captions: paste its transcript or upload a subtitle file (.srt, .vtt or .txt). Timestamps in the file are kept.')}</p>
              <textarea value={manualText} onChange={(e) => { setManualText(e.target.value); setManualName(undefined); }} disabled={locked} rows={6} data-testid="study-manual-text"
                placeholder={tr('Paste the transcript here…')}
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent/40" />
              <div className="flex flex-wrap items-center gap-2">
                <input ref={fileRef} type="file" accept={SUBTITLE_ACCEPT} className="hidden" data-testid="study-manual-file"
                  onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
                <Button type="button" size="sm" variant="ghost" onClick={() => fileRef.current?.click()} disabled={locked} leftIcon={<Upload className="w-4 h-4" />}>
                  {tr('Upload subtitle file')}
                </Button>
                {manualName && <span className="inline-flex items-center gap-1 text-xs text-fg-muted"><FileUp className="w-3.5 h-3.5" />{manualName}</span>}
                <input value={manualTitle} onChange={(e) => setManualTitle(e.target.value)} disabled={locked} placeholder={tr('Title (optional)')}
                  className="min-w-0 flex-1 rounded-md border border-border bg-canvas px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent/40" />
              </div>
              <input value={linkInput} onChange={(e) => setUrl(e.target.value)} disabled={locked} placeholder={tr('YouTube link (optional, for timestamp links)')}
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-accent/40" />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" loading={busy} disabled={locked || (mode === 'link' ? !linkInput.trim() : !manualText.trim())}
              leftIcon={!busy ? <Sparkles className="w-4 h-4" /> : undefined} data-testid="study-generate">
              {busy ? tr('Working…') : tr('Generate study notes')}
            </Button>
            <label className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
              {tr('Notes language')}
              <select value={notesLanguageState} onChange={(e) => setNotesLanguage(e.target.value as NotesLanguage)} disabled={locked} data-testid="study-language"
                className="rounded-md border border-border bg-canvas px-2 py-1 text-xs">
                <option value="English">English</option>
                <option value="Hindi">हिन्दी (Hindi)</option>
              </select>
            </label>
          </div>
        </form>

        {/* Error */}
        {error && !busy && (
          <div className="rounded-lg border border-danger/30 bg-danger/10 p-3 space-y-2" role="alert" data-testid="study-error" data-code={error.code}>
            <p className="text-sm text-danger">
              {error.message}
              {offerImport && <> {tr(MANUAL_IMPORT_HINT)}</>}
            </p>
            <div className="flex flex-wrap gap-2">
              {error.retryable && (
                <Button size="sm" variant="ghost" onClick={() => void generate({ force: true })} leftIcon={<RefreshCw className="w-4 h-4" />}>{tr('Try again')}</Button>
              )}
              {offerImport && (
                <Button size="sm" variant="ghost" onClick={switchToManual} leftIcon={<ClipboardPaste className="w-4 h-4" />} data-testid="study-use-manual">
                  {tr('Paste transcript / subtitles')}
                </Button>
              )}
            </div>
          </div>
        )}

        {progress && <ProgressPanel progress={progress} tr={tr} onCancel={cancel} />}

        {/* Result */}
        {entry && g && !busy && (
          <div className="space-y-4" data-testid="study-result">
            <div className="rounded-lg border border-border bg-surface p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold break-words">{g.title || entry.title}</h2>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    {videoId && (
                      <a href={watchUrl(videoId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                        <ExternalLink className="w-3 h-3" />{tr('Watch video')}
                      </a>
                    )}
                    <span className="text-fg-subtle">{entry.language === 'Hindi' ? 'हिन्दी' : 'English'}</span>
                    {fromHistory && <span className="text-fg-subtle">{tr('Loaded from history')}</span>}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button type="button" onClick={() => void copyNotes()} className="rounded-md p-1.5 text-fg-subtle hover:text-accent hover:bg-surface-2" title={tr('Copy notes')} aria-label={tr('Copy notes')} data-testid="study-copy">
                    <Copy className="w-4 h-4" />
                  </button>
                  {entry.input.url && (
                    <button type="button" onClick={() => {
                        const lang: NotesLanguage = entry.language === 'Hindi' ? 'Hindi' : 'English';
                        setMode('link'); setUrl(entry.input.url!); setNotesLanguage(lang);
                        void generate({ force: true, url: entry.input.url!, language: lang, mode: 'link' });
                      }}
                      className="rounded-md p-1.5 text-fg-subtle hover:text-accent hover:bg-surface-2" title={tr('Generate again')} aria-label={tr('Generate again')}>
                      <RotateCcw className="w-4 h-4" />
                    </button>
                  )}
                  <button type="button" onClick={() => removeEntry(entry.key)} className="rounded-md p-1.5 text-fg-subtle hover:text-danger hover:bg-surface-2" title={tr('Remove')} aria-label={tr('Remove')}>
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <CoverageBadge coverage={entry.coverage} tr={tr} retrying={regenerating === 'missing'}
                onRetryMissing={canRegenerate && failedIndexes.length ? () => void regenerate(failedIndexes, 'missing') : undefined} />
            </div>

            {/* Tabs */}
            <div className="flex items-center gap-1 rounded-lg border border-border bg-surface p-1 overflow-x-auto" role="tablist">
              {(Object.keys(TAB_ICONS) as Tab[]).map((key) => {
                const Icon = TAB_ICONS[key];
                const count = key === 'notes' ? g.sections.length : key === 'quiz' ? g.quiz.length : g.flashcards.length;
                return (
                  <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)} data-testid={`study-tab-${key}`}
                    className={cn('inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors whitespace-nowrap',
                      tab === key ? 'bg-accent text-accent-fg' : 'text-fg-muted hover:bg-surface-2')}>
                    <Icon className="w-4 h-4" />
                    {key === 'notes' ? tr('Notes') : key === 'quiz' ? tr('Quiz') : tr('Flashcards')}
                    <span className={cn('text-xs', tab === key ? 'text-accent-fg/70' : 'text-fg-subtle')}>{count}</span>
                  </button>
                );
              })}
            </div>

            {tab === 'notes' && (
              <div className="lg:grid lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-4">
                {/* Section navigation */}
                <nav className="mb-3 lg:mb-0 lg:sticky lg:top-0 lg:self-start lg:max-h-[70vh] lg:overflow-y-auto" aria-label={tr('Sections')} data-testid="study-section-nav">
                  <div className="flex gap-1 overflow-x-auto lg:flex-col lg:overflow-visible">
                    {visibleSections.map((s) => (
                      <a key={s.id} href={`#${s.id}`} onClick={(e) => { e.preventDefault(); document.getElementById(s.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}
                        className="shrink-0 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-surface-2 hover:text-fg lg:truncate">
                        {s.heading}
                      </a>
                    ))}
                  </div>
                </nav>

                <div className="space-y-4 min-w-0">
                  <label className="relative block">
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-fg-subtle" />
                    <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={tr('Search notes…')} data-testid="study-search"
                      className="w-full rounded-md border border-border bg-canvas pl-8 pr-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40" />
                    {q && <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-fg-subtle" data-testid="study-search-count">{matchCount} {tr('matches')}</span>}
                  </label>

                  {!q && (g.mainTopic || g.overview) && (
                    <div className="rounded-lg border border-border bg-surface p-4 space-y-2">
                      <div className="flex items-center gap-2"><h3 className="text-sm font-semibold">{tr('Overview')}</h3><Provenance kind="ai" tr={tr} /></div>
                      {g.mainTopic && <p className="text-sm text-fg"><span className="font-medium">{tr('Main topic')}:</span> {g.mainTopic}</p>}
                      {g.overview && <p className="text-sm text-fg-muted whitespace-pre-wrap">{g.overview}</p>}
                    </div>
                  )}

                  {visibleSections.map((s) => (
                    <section key={s.id} id={s.id} className="scroll-mt-4 rounded-lg border border-border bg-surface p-4 space-y-2" data-testid="study-section">
                      <div className="flex items-start justify-between gap-3">
                        <h3 className="text-sm font-semibold text-fg">{s.heading}</h3>
                        <div className="flex shrink-0 items-center gap-1">
                          <Timestamp videoId={videoId} seconds={ts(s.timestamp)} tr={tr} />
                          {canRegenerate && (
                            <button type="button" onClick={() => void regenerate(s.chunkIndexes, s.id)} disabled={Boolean(regenerating)}
                              className="rounded p-1 text-fg-subtle hover:text-accent hover:bg-surface-2 disabled:opacity-40" title={tr('Regenerate this section')} aria-label={tr('Regenerate this section')}>
                              <RefreshCw className={cn('w-3.5 h-3.5', regenerating === s.id && 'animate-spin')} />
                            </button>
                          )}
                        </div>
                      </div>
                      {(s.body || s.points.length > 0) && (
                        <div className="space-y-1">
                          {!s.body && <Provenance kind="transcript" tr={tr} />}
                          <Markdown text={sectionMarkdown(s)} />
                        </div>
                      )}
                      {s.examples.length > 0 && (
                        <div className="text-sm text-fg-muted">
                          <p className="text-xs font-semibold text-fg-subtle">{tr('Examples')}</p>
                          <ul className="list-disc pl-5">{s.examples.map((ex, i) => <li key={i}>{ex}</li>)}</ul>
                        </div>
                      )}
                      {s.explanation && (
                        <div className="rounded-md border border-violet-500/20 bg-violet-500/5 p-2.5 space-y-1">
                          <Provenance kind="ai" tr={tr} />
                          <Markdown text={s.explanation} />
                        </div>
                      )}
                    </section>
                  ))}

                  {visibleDefinitions.length > 0 && (
                    <div className="rounded-lg border border-border bg-surface p-4" data-testid="study-definitions">
                      <h3 className="text-sm font-semibold mb-2">{tr('Definitions')}</h3>
                      <dl className="space-y-2">
                        {visibleDefinitions.map((d, i) => (
                          <div key={i} className="flex items-start justify-between gap-3 text-sm">
                            <dt className="font-medium text-fg shrink-0">{d.term}</dt>
                            <dd className="min-w-0 flex-1 text-fg-muted">— {d.definition}</dd>
                            <dd className="shrink-0"><Timestamp videoId={videoId} seconds={ts(d.timestamp)} tr={tr} /></dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}

                  {visibleConcepts.length > 0 && (
                    <TimedList title={tr('Key concepts')} items={visibleConcepts} videoId={videoId} ts={ts} tr={tr} />
                  )}
                  {visibleFacts.length > 0 && (
                    <TimedList title={tr('Important facts')} items={visibleFacts} videoId={videoId} ts={ts} tr={tr} />
                  )}

                  {visibleFormulas.length > 0 && (
                    <div className="rounded-lg border border-border bg-surface p-4 space-y-3" data-testid="study-formulas">
                      <h3 className="text-sm font-semibold">{tr('Formulas')}</h3>
                      {visibleFormulas.map((f, i) => (
                        <div key={i} className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <Markdown text={displayMath(f.latex)} />
                            {f.meaning && <p className="text-xs text-fg-muted">{f.meaning}</p>}
                          </div>
                          <Timestamp videoId={videoId} seconds={ts(f.timestamp)} tr={tr} />
                        </div>
                      ))}
                    </div>
                  )}

                  {visibleSummary.length > 0 && (
                    <div className="rounded-lg border border-accent/30 bg-accent/5 p-4" data-testid="study-revision">
                      <div className="flex items-center gap-2 mb-2"><h3 className="text-sm font-semibold">{tr('Revision summary')}</h3><Provenance kind="ai" tr={tr} /></div>
                      <ol className="list-decimal pl-5 text-sm text-fg-muted space-y-1">{visibleSummary.map((r, i) => <li key={i}>{r}</li>)}</ol>
                    </div>
                  )}

                  {!g.sections.length && <Empty text={tr('No notes were generated for this video.')} />}
                  {q && matchCount === 0 && <Empty text={tr('Nothing in the notes matches your search.')} />}
                </div>
              </div>
            )}

            {tab === 'quiz' && (
              <div className="space-y-3">
                {g.quiz.map((question, i) => (
                  <QuizCard key={`${entry.key}-${i}`} q={{ ...question, timestamp: ts(question.timestamp) ?? null }} n={i + 1} videoId={videoId} tr={tr}
                    picked={answered[i]} onAnswer={(pick) => setAnswered((prev) => ({ ...prev, [i]: pick }))} />
                ))}
                {!g.quiz.length && <Empty text={tr('No quiz questions were generated for this video.')} />}
                {g.quiz.length > 0 && (
                  <div className="flex items-center justify-between text-xs text-fg-subtle">
                    <span data-testid="study-quiz-score">{tr('Score')}: {correct} / {Object.keys(answered).length} · {tr('Answered')} {Object.keys(answered).length} / {g.quiz.length}</span>
                    {Object.keys(answered).length > 0 && <button type="button" className="hover:text-accent" onClick={() => setAnswered({})}>{tr('Reset quiz')}</button>}
                  </div>
                )}
              </div>
            )}

            {tab === 'flashcards' && (
              <div className="space-y-4">
                <FlashcardDeck cards={g.flashcards.map((c) => ({ ...c, timestamp: ts(c.timestamp) ?? null }))} videoId={videoId} tr={tr} />
                {!g.flashcards.length && <Empty text={tr('No flashcards were generated for this video.')} />}
              </div>
            )}
          </div>
        )}

        {!entry && !busy && !error && (
          <div className="rounded-lg border border-dashed border-border bg-surface/50 p-8 text-center">
            <BookOpen className="mx-auto w-8 h-8 text-fg-subtle" />
            <p className="mt-3 text-sm text-fg-muted max-w-md mx-auto">
              {tr('Paste any YouTube video link with captions. Solo reads the complete transcript — even for long lectures — and builds structured notes, a quiz and flashcards, each tied to the moment in the video it came from.')}
            </p>
          </div>
        )}

        {/* History */}
        {history.length > 0 && (
          <div className="rounded-lg border border-border bg-surface p-3 space-y-2" data-testid="study-history">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle"><History className="w-3.5 h-3.5" />{tr('Recent')}</p>
            <ul className="divide-y divide-border">
              {history.map((h) => (
                <li key={h.key} className="flex items-center gap-2 py-1.5">
                  <button type="button" onClick={() => { setError(null); show(h, true); }} disabled={locked}
                    className={cn('min-w-0 flex-1 truncate text-left text-sm hover:text-accent', entry?.key === h.key ? 'text-accent' : 'text-fg-muted')} title={h.title}>
                    {h.title}
                  </button>
                  <span className="shrink-0 text-[11px] text-fg-subtle">{h.language === 'Hindi' ? 'हि' : 'EN'}</span>
                  <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                    h.coverage.status === 'complete' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300')}>
                    {h.coverage.status === 'complete' ? tr('Complete') : h.coverage.status === 'partial' ? tr('Partial') : tr('Unverified')}
                  </span>
                  <button type="button" onClick={() => removeEntry(h.key)} disabled={locked} className="shrink-0 disabled:opacity-50 rounded p-1 text-fg-subtle hover:text-danger hover:bg-surface-2" title={tr('Remove')} aria-label={tr('Remove')}>
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function TimedList({ title, items, videoId, ts, tr }: {
  title: string;
  items: { text: string; timestamp: number | null }[];
  videoId: string | null;
  ts: (s: number | null | undefined) => number | null | undefined;
  tr: (s: string) => string;
}) {
  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <div className="flex items-center gap-2 mb-2"><h3 className="text-sm font-semibold">{title}</h3><Provenance kind="transcript" tr={tr} /></div>
      <ul className="space-y-1.5">
        {items.map((item, i) => (
          <li key={i} className="flex items-start justify-between gap-3 text-sm text-fg-muted">
            <span>• {item.text}</span>
            <Timestamp videoId={videoId} seconds={ts(item.timestamp)} tr={tr} />
          </li>
        ))}
      </ul>
    </div>
  );
}
