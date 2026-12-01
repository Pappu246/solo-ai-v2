import { useEffect, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronLeft, ChevronRight, Clock, ExternalLink, RotateCcw, X, Shuffle,
} from 'lucide-react';
import { Button } from '../ui';
import { cn } from '../../lib/cn';
import { PROSE, useMarkdownHtml } from './useMarkdownHtml';
import { watchUrl } from '../../lib/study/study';
import { formatClock } from '../../lib/study/pdfContract';
import { captionsEndEarly } from '../../lib/study/merge';
import type { StudyCoverage, StudyFlashcard, StudyProgress, StudyQuestion } from '../../lib/study/types';

type Tr = (text: string) => string;

/** Markdown block with a plain-text fallback while the renderer loads. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMarkdownHtml(text);
  return html
    ? <div className={cn(PROSE, className)} dangerouslySetInnerHTML={{ __html: html }} />
    : <div className={cn(PROSE, 'whitespace-pre-wrap', className)}>{text}</div>;
}

/** Timestamp chip: a jump link for YouTube videos, a plain label for imported transcripts. */
export function Timestamp({ videoId, seconds, tr }: { videoId: string | null; seconds: number | null | undefined; tr: Tr }) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const label = formatClock(seconds);
  const cls = 'inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] tabular-nums text-fg-muted';
  if (!videoId) {
    return <span className={cls} title={tr('Time in the transcript')}><Clock className="w-3 h-3" />{label}</span>;
  }
  return (
    <a href={watchUrl(videoId, seconds)} target="_blank" rel="noreferrer" data-testid="study-timestamp"
      className={cn(cls, 'hover:text-accent hover:border-accent/40')} title={tr('Jump to this moment')}>
      <Clock className="w-3 h-3" />{label}<ExternalLink className="w-3 h-3" />
    </a>
  );
}

function rangeLabel(r: { start: number; end: number }, timed: boolean, tr: Tr): string {
  return timed ? `${formatClock(r.start)}–${formatClock(r.end)}` : tr('part of the text');
}

/** Complete / partial / unverified coverage, with the exact missing ranges. */
export function CoverageBadge({ coverage, tr, onRetryMissing, retrying }: {
  coverage: StudyCoverage; tr: Tr; onRetryMissing?: () => void; retrying?: boolean;
}) {
  const failed = coverage.missingRanges.filter((r) => r.reason === 'failed');
  const limited = coverage.missingRanges.filter((r) => r.reason === 'limit');
  const pct = coverage.totalSegments ? Math.floor((coverage.processedSegments / coverage.totalSegments) * 100) : 0;
  const early = captionsEndEarly(coverage);
  return (
    <div data-testid="study-coverage" data-status={coverage.status} className={cn(
      'rounded-md border px-3 py-2 text-xs space-y-1',
      coverage.status === 'complete' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200' : 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-100',
    )}>
      <p className="flex items-center gap-1.5 font-medium">
        {coverage.status === 'complete' ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
        {coverage.status === 'complete'
          ? `${tr('Complete coverage')} — ${tr('all')} ${coverage.totalSegments} ${tr('transcript lines were processed.')}`
          : coverage.status === 'partial'
            ? `${tr('Partial coverage')} — ${coverage.processedSegments} / ${coverage.totalSegments} ${tr('transcript lines')} (${pct}%)`
            : tr('Coverage not verified — made by the older study service, which may have read only part of the transcript.')}
      </p>
      {failed.length > 0 && (
        <p>
          {tr('Missing (failed to process)')}: {failed.map((r) => rangeLabel(r, coverage.timed, tr)).join(', ')}
          {onRetryMissing && (
            <button type="button" onClick={onRetryMissing} disabled={retrying} data-testid="study-retry-missing"
              className="ml-2 inline-flex items-center gap-1 rounded border border-current/30 px-1.5 py-0.5 font-medium hover:bg-black/5 disabled:opacity-50">
              <RotateCcw className={cn('w-3 h-3', retrying && 'animate-spin')} />{tr('Retry missing parts')}
            </button>
          )}
        </p>
      )}
      {limited.length > 0 && (
        <p>{tr('Not processed (video too long for one study guide)')}: {limited.map((r) => rangeLabel(r, coverage.timed, tr)).join(', ')}</p>
      )}
      {early && coverage.transcriptEnd !== null && coverage.videoDuration !== null && (
        <p>{tr('Captions end at')} {formatClock(coverage.transcriptEnd)} {tr('but the video is')} {formatClock(coverage.videoDuration)} {tr('long — later speech has no captions.')}</p>
      )}
      {coverage.captionKind === 'asr' && <p className="opacity-80">{tr('Based on auto-generated captions, which can contain recognition mistakes.')}</p>}
      {coverage.source === 'import' && <p className="opacity-80">{tr('Based on the transcript you imported.')}</p>}
    </div>
  );
}

/** Real progress: transcript → parts (n of m) → final summary. */
export function ProgressPanel({ progress, tr, onCancel }: { progress: StudyProgress; tr: Tr; onCancel: () => void }) {
  const { phase, totalChunks, doneChunks, failedChunks } = progress;
  const finished = doneChunks + failedChunks;
  const pct = phase === 'transcript' ? 3 : phase === 'synthesis' || phase === 'done' ? 97 : totalChunks ? 5 + Math.round((finished / totalChunks) * 90) : 5;
  const label = phase === 'transcript'
    ? tr('Fetching the full transcript…')
    : phase === 'chunks'
      ? `${tr('Making notes for part')} ${Math.min(finished + 1, totalChunks)} / ${totalChunks}…`
      : tr('Writing the overview and revision summary…');
  return (
    <div className="rounded-lg border border-border bg-surface p-4 space-y-3" data-testid="study-progress" role="status" aria-live="polite">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-fg-muted">{label}</p>
        <Button size="sm" variant="ghost" onClick={onCancel}>{tr('Cancel')}</Button>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
        <div className="h-full rounded-full bg-accent transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
      {totalChunks > 1 && (
        <div className="flex flex-wrap gap-1" aria-hidden>
          {progress.chunks.map((c) => (
            <span key={c.index} title={progress.timed ? `${formatClock(c.start)}–${formatClock(c.end)}` : undefined}
              className={cn('h-2 w-4 rounded-sm',
                c.status === 'done' ? 'bg-accent' : c.status === 'failed' ? 'bg-danger' : c.status === 'running' ? 'bg-accent/40 animate-pulse' : 'bg-surface-2')} />
          ))}
        </div>
      )}
      {failedChunks > 0 && <p className="text-xs text-danger">{failedChunks} {tr('part(s) failed — they will be listed as missing.')}</p>}
    </div>
  );
}

/** A multiple-choice question with answer reveal and explanation. */
export function QuizCard({ q, n, videoId, picked, onAnswer, tr }: {
  q: StudyQuestion; n: number; videoId: string | null; picked: number | undefined; onAnswer: (picked: number) => void; tr: Tr;
}) {
  const answered = picked !== undefined;
  return (
    <div className="rounded-lg border border-border bg-surface p-4" data-testid="study-quiz-question">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium text-fg"><span className="text-fg-subtle mr-1">{n}.</span>{q.question}</p>
        <Timestamp videoId={videoId} seconds={q.timestamp} tr={tr} />
      </div>
      <div className="mt-3 space-y-2">
        {q.options.map((option, i) => {
          const isAnswer = i === q.answerIndex;
          const isPicked = i === picked;
          return (
            <button key={i} type="button" disabled={answered} onClick={() => onAnswer(i)}
              className={cn(
                'w-full flex items-center gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors',
                'border-border bg-canvas hover:border-accent/40 hover:bg-surface-2',
                answered && isAnswer && 'border-emerald-500/60 bg-emerald-500/10',
                answered && !isAnswer && isPicked && 'border-danger/60 bg-danger/10',
                answered && 'cursor-default',
              )}>
              <span className="w-4 shrink-0 text-xs text-fg-subtle">{String.fromCharCode(65 + i)}</span>
              {answered && isAnswer ? <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" /> : null}
              {answered && !isAnswer && isPicked ? <X className="w-3.5 h-3.5 text-danger shrink-0" /> : null}
              <span className={cn(answered && isAnswer ? 'text-emerald-700 dark:text-emerald-300' : 'text-fg')}>{option}</span>
            </button>
          );
        })}
      </div>
      {answered && q.explanation && <p className="mt-3 rounded-md bg-surface-2 px-3 py-2 text-xs text-fg-muted">{q.explanation}</p>}
    </div>
  );
}

/** Flip-card deck. The card resets to its front whenever the index changes. */
export function FlashcardDeck({ cards, videoId, tr }: { cards: StudyFlashcard[]; videoId: string | null; tr: Tr }) {
  const [order, setOrder] = useState<number[]>(() => cards.map((_, i) => i));
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  useEffect(() => { setOrder(cards.map((_, i) => i)); setIndex(0); setFlipped(false); }, [cards]);
  if (!cards.length) return null;
  const card = cards[order[index] ?? 0] ?? cards[0];
  const go = (next: number) => { setIndex(next); setFlipped(false); };
  const shuffle = () => {
    const next = [...order];
    for (let i = next.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [next[i], next[j]] = [next[j], next[i]];
    }
    setOrder(next);
    go(0);
  };
  return (
    <div className="mx-auto w-full max-w-xl" data-testid="study-flashcards">
      <div className="flex items-center justify-between mb-3">
        <span className="text-xs text-fg-subtle tabular-nums">{index + 1} / {cards.length}</span>
        <Timestamp videoId={videoId} seconds={card.timestamp} tr={tr} />
      </div>
      <button type="button" onClick={() => setFlipped((f) => !f)} data-testid="study-flashcard"
        className="w-full rounded-lg border border-border bg-surface p-8 text-center min-h-[160px] flex flex-col items-center justify-center gap-2 hover:border-accent/40 transition-colors">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{flipped ? tr('Answer') : tr('Question')}</span>
        <span className={cn('text-base font-medium', flipped ? 'text-accent' : 'text-fg')}>{flipped ? card.back : card.front}</span>
        <span className="text-[11px] text-fg-subtle">{tr('Tap to flip')}</span>
      </button>
      <div className="mt-3 flex items-center justify-center gap-2">
        <Button size="sm" variant="ghost" onClick={() => go(Math.max(0, index - 1))} disabled={index === 0} leftIcon={<ChevronLeft className="w-4 h-4" />}>{tr('Prev')}</Button>
        <Button size="sm" variant="ghost" onClick={shuffle} leftIcon={<Shuffle className="w-4 h-4" />}>{tr('Shuffle')}</Button>
        <Button size="sm" variant="ghost" onClick={() => go(Math.min(cards.length - 1, index + 1))} disabled={index === cards.length - 1} leftIcon={<ChevronRight className="w-4 h-4" />}>{tr('Next')}</Button>
      </div>
    </div>
  );
}

export function Empty({ text }: { text: string }) {
  return <p className="rounded-lg border border-dashed border-border bg-surface/50 p-6 text-center text-sm text-fg-subtle">{text}</p>;
}

/** Small "AI explanation" / "From the video" provenance label. */
export function Provenance({ kind, tr }: { kind: 'transcript' | 'ai'; tr: Tr }) {
  return kind === 'ai'
    ? <span className="rounded bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-700 dark:text-violet-300">{tr('AI explanation')}</span>
    : <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700 dark:text-sky-300">{tr('From the video')}</span>;
}
