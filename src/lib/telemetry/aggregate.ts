import type { ContentSession, TelemetryEvent } from "./schema";

export interface AggregatedSession {
  contentId: string;
  sessionId: string;
  dwellTimeMs: number;
  scrollDepthPct: number;
  latexFocusTimeMs: number;
  hintViewCount: number;
  hintFirstViewedAtMs: number | null;
  hintOrdersViewed: number[];
  answerRevealed: boolean;
  liked: boolean;
  scrapped: boolean;
  interactionCount: number;
  /** 마지막 열람 구간까지 view_end 로 닫혀 있는지. false 면 아직 읽는 중인 세션이다. */
  finalized: boolean;
  rawEvents: TelemetryEvent[];
}

/**
 * 세션 이벤트 스트림이 닫혀 있는지(= 아직 열린 view_start 가 없는지).
 * 클라이언트(버퍼 정리)와 서버(선호도 반영 시점)가 같은 규칙을 쓰도록 여기서만 정의한다.
 */
export function isSessionFinalized(events: TelemetryEvent[]): boolean {
  let open = false;
  let sawViewEnd = false;
  for (const event of events) {
    if (event.type === "view_start") open = true;
    else if (event.type === "view_end") {
      open = false;
      sawViewEnd = true;
    }
  }
  return !open && sawViewEnd;
}

/**
 * 같은 sessionId 로 도착한 이벤트 스트림을 합친다.
 *
 * 클라이언트는 열린 세션의 **누적 스냅샷**(view_start 이후 모든 이벤트)을 배치마다 다시 보낸다.
 * 그래서 기존 스트림이 새 스트림의 접두사이면 새 스트림이 최신본이고(같은 길이면 기존 유지),
 * 접두사 관계가 아니면(카드 재진입처럼 atMs 가 0부터 다시 시작하는 새 열람 구간) 받은 순서대로 이어 붙인다.
 */
export function mergeSessionEvents(existing: TelemetryEvent[], incoming: TelemetryEvent[]): TelemetryEvent[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;
  const shared = Math.min(existing.length, incoming.length);
  let samePrefix = true;
  for (let i = 0; i < shared; i++) {
    if (JSON.stringify(existing[i]) !== JSON.stringify(incoming[i])) {
      samePrefix = false;
      break;
    }
  }
  if (samePrefix) return incoming.length > existing.length ? incoming : existing;
  return [...existing, ...incoming];
}

/**
 * Reduces one content session's raw event stream into the aggregate fields
 * `UserBehaviorLog` stores. Kept pure/sync so it can run both server-side
 * (API route) and in a unit test without a DB.
 *
 * 세션은 5초 배치마다 잘려서가 아니라 한 번에 이어 붙인 전체 스트림을 넘겨야 한다
 * (서버는 mergeSessionEvents 로 합친 스트림 전체를 다시 집계한다).
 * 체류 시간은 열린 view_start ~ view_end 구간의 합이고, 아직 view_end 가 없는
 * 스트림(읽는 중 스냅샷)은 마지막 이벤트 시각까지를 체류로 센다.
 */
export function aggregateSession(session: ContentSession): AggregatedSession {
  let dwellTimeMs = 0;
  let currentViewStartMs: number | null = null;
  let currentViewMaxAtMs = 0;
  let sawViewEnd = false;
  let maxScrollDepthPct = 0;
  let latexFocusTimeMs = 0;
  const openLatexBlocks = new Map<string, number>();
  let hintViewCount = 0;
  let hintFirstViewedAtMs: number | null = null;
  const hintOrdersViewed: number[] = [];
  let answerRevealed = false;
  let liked = false;
  let scrapped = false;
  let interactionCount = 0;

  const closeOpenLatexBlocks = (atMs: number) => {
    for (const start of openLatexBlocks.values()) {
      if (atMs > start) latexFocusTimeMs += atMs - start;
    }
    openLatexBlocks.clear();
  };

  for (const event of session.events) {
    if (currentViewStartMs !== null) currentViewMaxAtMs = Math.max(currentViewMaxAtMs, event.atMs);

    switch (event.type) {
      case "view_start":
        // 카드가 다시 들어오면 atMs 가 0부터 다시 시작한다(useContentTracking).
        // 앞 구간이 아직 열려 있으면 마지막 이벤트 시각까지를 체류로 확정하고 새 구간을 연다.
        if (currentViewStartMs !== null) {
          dwellTimeMs += Math.max(0, currentViewMaxAtMs - currentViewStartMs);
          closeOpenLatexBlocks(currentViewMaxAtMs);
        }
        currentViewStartMs = event.atMs;
        currentViewMaxAtMs = event.atMs;
        break;
      case "view_end":
        sawViewEnd = true;
        closeOpenLatexBlocks(event.atMs);
        if (currentViewStartMs !== null) {
          dwellTimeMs += Math.max(0, event.atMs - currentViewStartMs);
          currentViewStartMs = null;
        }
        break;
      case "scroll_progress":
        maxScrollDepthPct = Math.max(maxScrollDepthPct, event.depthPct);
        interactionCount++;
        break;
      case "latex_focus_start":
        openLatexBlocks.set(event.blockId, event.atMs);
        break;
      case "latex_focus_end": {
        const start = openLatexBlocks.get(event.blockId);
        if (start !== undefined) {
          latexFocusTimeMs += Math.max(0, event.atMs - start);
          openLatexBlocks.delete(event.blockId);
        }
        break;
      }
      case "hint_view":
        hintViewCount++;
        hintOrdersViewed.push(event.order);
        hintFirstViewedAtMs ??= event.atMs;
        interactionCount++;
        break;
      case "answer_reveal":
        answerRevealed = true;
        interactionCount++;
        break;
      case "like":
        liked = true;
        interactionCount++;
        break;
      case "unlike":
        liked = false;
        break;
      case "scrap":
        scrapped = true;
        interactionCount++;
        break;
      case "unscrap":
        scrapped = false;
        break;
      case "widget_interact":
        interactionCount++;
        break;
    }
  }

  // 아직 닫히지 않은 구간(읽는 중 스냅샷)은 마지막 이벤트 시각까지를 체류·LaTeX 집중 시간으로 센다.
  if (currentViewStartMs !== null) {
    dwellTimeMs += Math.max(0, currentViewMaxAtMs - currentViewStartMs);
    closeOpenLatexBlocks(currentViewMaxAtMs);
  }
  // A latex block still open at view_end (no matching focus_end) counts up
  // to the end of the session instead of being dropped — view_end 에서 이미 닫았다.

  return {
    contentId: session.contentId,
    sessionId: session.sessionId,
    dwellTimeMs,
    scrollDepthPct: maxScrollDepthPct,
    latexFocusTimeMs,
    hintViewCount,
    hintFirstViewedAtMs,
    hintOrdersViewed,
    answerRevealed,
    liked,
    scrapped,
    interactionCount,
    finalized: sawViewEnd && currentViewStartMs === null,
    rawEvents: session.events,
  };
}
