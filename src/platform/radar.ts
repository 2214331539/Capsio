import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/** A recommended paper, news story or blog post as the recommendations page shows it. */
export type Recommendation = {
  id: string;
  kind: 'paper' | 'news' | 'blog';
  /** The model's Chinese title. */
  title: string;
  originalTitle: string;
  summary: string;
  reason: string;
  authors: string[];
  /** A paper's journal or conference; a post's site. */
  venue: string | null;
  published: string | null;
  url: string;
  pdfUrl: string | null;
  state: 'saved' | 'dismissed' | 'later' | null;
  /** Other sources that reported the same event. */
  also: { source: string; url: string }[];
  /** How many authors it has; `authors` holds the first six. */
  authorCount: number;
  /** The original abstract, or the start of the post. */
  abstract: string;
  /** The close reading, once written; `digest()` writes it. */
  digest: RecommendationDigest | null;
};

/** A recommendation read closely for this researcher. */
export type RecommendationDigest = {
  /** Why it is for them, naming the project's topics or library papers. */
  reason: string;
  summary: string;
  /** Problem, method and result for a paper; event, details and impact for a post. */
  points: { label: string; text: string }[];
  /** The project's topics it belongs to. */
  topics: string[];
  /** The library papers it is closest to, by title. */
  related: string[];
};

/** A project's recommendations: the latest brief, or why there is none yet. */
export type Recommendations = {
  state: 'off' | 'needsPapers' | 'noModel' | 'preparing' | 'ready';
  day: string | null;
  items: Recommendation[];
  later: Recommendation[];
  /** The day's big news in the user's fields, the same on every project's page. */
  highlights: Recommendation[];
};

export type RecommendationAction = 'opened' | 'later' | 'dismissed' | 'saved';

export type SaveOutcome = { kind: 'added'; paperId: string } | { kind: 'link'; url: string };

/** A new daily brief, made in the background. */
export type BriefEvent = { projectId: string; day: string; count: number };

/** A recommendation worth telling at once, and why. */
export type AlertEvent = { projectId: string; workId: string; title: string; why: string };

function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) return Promise.reject(new Error('推荐只能在 Capsio 桌面应用中使用。'));
  return invoke<T>(name, args);
}

/**
 * Recommendations work in the background by themselves; the app only says which project is
 * open, shows the results and passes on what the user does with them.
 */
export const radar = {
  visit: (projectId: string) =>
    isTauri() ? command<void>('radar_visit', { projectId }) : Promise.resolve(),
  view: (projectId: string) => command<Recommendations>('radar_view', { projectId }),
  feedback: (
    projectId: string,
    workId: string,
    action: RecommendationAction,
    options: { reason?: string; undo?: boolean } = {},
  ) => command<void>('radar_feedback', { projectId, workId, action, ...options }),
  save: (projectId: string, workId: string) =>
    command<SaveOutcome>('radar_save', { projectId, workId }),
  /** A recommendation's close reading, written the first time it is asked for. */
  digest: (projectId: string, workId: string) =>
    command<RecommendationDigest>('radar_digest', { projectId, workId }),
  clear: () => command<void>('radar_clear'),
  /** A question put to the assistant (only the user's words), for the account profile. */
  note: (projectId: string, text: string) =>
    isTauri() ? command<void>('radar_note', { projectId, text }) : Promise.resolve(),
  /** What the assistant is told about the user and the project; empty when off. */
  context: (projectId: string) =>
    isTauri() ? command<string>('radar_context', { projectId }) : Promise.resolve(''),
  briefs: (callback: (event: BriefEvent) => void) =>
    isTauri()
      ? listen<BriefEvent>('radar-brief', (event) => callback(event.payload))
      : Promise.resolve(() => {}),
  alerts: (callback: (event: AlertEvent) => void) =>
    isTauri()
      ? listen<AlertEvent>('radar-alert', (event) => callback(event.payload))
      : Promise.resolve(() => {}),
};
export type Radar = typeof radar;
