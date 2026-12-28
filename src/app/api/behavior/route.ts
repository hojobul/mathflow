import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { BehaviorBatchPayload, type TelemetryEvent } from "@/lib/telemetry/schema";
import { aggregateSession, isSessionFinalized, mergeSessionEvents } from "@/lib/telemetry/aggregate";
import { aggregatedSessionToScoreInput, computeInterestScore } from "@/lib/recommendation/scoreEngine";
import { applyPreferenceUpdate } from "@/lib/recommendation/preferenceUpdater";

/**
 * Batched behavior telemetry ingestion (2단계 §2).
 *
 * Accepts one `BehaviorBatchPayload` (possibly several content sessions),
 * upserts one `UserBehaviorLog` row per session, scores it, and folds the
 * score into the user's category/style preference vectors. Runs off the
 * main UI thread on the client (see `useBehaviorTracker`), and is itself
 * cheap enough server-side to run per-batch rather than needing a queue —
 * revisit with Vercel Queues if ingestion volume grows past what a single
 * Function invocation should own per request.
 *
 * 클라이언트는 5초마다 열린 세션의 누적 스냅샷을 다시 보낸다(BehaviorTrackerProvider).
 * 그래서 행마다 저장된 rawEvents 와 이번 배치의 이벤트를 합친 **전체 스트림**을 다시 집계해
 * 덮어쓴다 — 이번 배치만 집계하면 스크롤 깊이·LaTeX 집중 시간·상호작용 수가 배치마다 지워진다.
 * 선호도(EMA)는 세션이 view_end 로 닫힌 첫 배치에서 딱 한 번만 반영한다(읽는 도중
 * 부분 집계로 quickSkip -2.0 감점이 반복 적용되지 않도록).
 */
export async function POST(req: NextRequest) {
  const json = await req.json().catch(() => null);
  const parsed = BehaviorBatchPayload.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }
  const payload = parsed.data;

  const contentIds = [...new Set(parsed.data.sessions.map((s) => s.contentId))];
  const contents = await prisma.content.findMany({
    where: { id: { in: contentIds } },
    select: {
      id: true,
      type: true,
      difficulty: true,
      estimatedSeconds: true,
      categories: { select: { categoryId: true } },
    },
  });
  const contentById = new Map(contents.map((c) => [c.id, c]));

  const results = await Promise.all(
    payload.sessions.map(async (session) => {
      const content = contentById.get(session.contentId);
      if (!content) return { contentId: session.contentId, skipped: true as const };

      const existing = await prisma.userBehaviorLog.findUnique({
        where: { sessionId: session.sessionId },
        select: { rawEvents: true },
      });
      const existingEvents = Array.isArray(existing?.rawEvents) ? (existing.rawEvents as unknown as TelemetryEvent[]) : [];
      const mergedEvents = mergeSessionEvents(existingEvents, session.events);
      const aggregated = aggregateSession({ ...session, events: mergedEvents });
      const scoreInput = aggregatedSessionToScoreInput(aggregated, content.estimatedSeconds);
      // 아직 읽는 중인 세션(finalized=false)에는 빠른 스킵 판정·감점을 보류한다 — view_end 로 확정될 때만 판정.
      const { score, quickSkip } = computeInterestScore(scoreInput, undefined, { finalized: aggregated.finalized });
      // 선호도 반영은 "이번 배치에서 처음으로 확정된" 세션에서만. 재전송·재진입 배치는 다시 반영하지 않는다.
      const preferenceApplied = aggregated.finalized && !isSessionFinalized(existingEvents);

      const widgetInteractions = mergedEvents.filter((e) => e.type === "widget_interact").length;

      const fields = {
        dwellTimeMs: aggregated.dwellTimeMs,
        scrollDepthPct: aggregated.scrollDepthPct,
        latexFocusTimeMs: aggregated.latexFocusTimeMs,
        hintViewCount: aggregated.hintViewCount,
        hintFirstViewedAtMs: aggregated.hintFirstViewedAtMs,
        answerRevealed: aggregated.answerRevealed,
        liked: aggregated.liked,
        scrapped: aggregated.scrapped,
        quickSkip,
        interactionCount: aggregated.interactionCount,
        rawEvents: mergedEvents,
        interestScore: score,
      };

      await prisma.userBehaviorLog.upsert({
        where: { sessionId: aggregated.sessionId },
        create: {
          userId: payload.userId,
          contentId: aggregated.contentId,
          sessionId: aggregated.sessionId,
          ...fields,
        },
        update: fields,
      });

      if (preferenceApplied) {
        await applyPreferenceUpdate({
          userId: payload.userId,
          contentId: aggregated.contentId,
          categoryIds: content.categories.map((c) => c.categoryId),
          contentType: content.type,
          difficulty: content.difficulty,
          interestScore: score,
          hintViewCount: aggregated.hintViewCount,
          answerRevealed: aggregated.answerRevealed,
          isCorrect: null, // grading (if any) arrives separately via /api/daily-quiz/submit
          widgetInteractions,
        });
      }

      return {
        contentId: session.contentId,
        skipped: false as const,
        interestScore: score,
        quickSkip,
        finalized: aggregated.finalized,
        preferenceApplied,
      };
    }),
  );

  return NextResponse.json({ processed: results.length, results });
}

// `navigator.sendBeacon` on `pagehide` posts as `Content-Type: text/plain`
// with no ability to set custom headers — Next's default body parsing still
// handles it since the payload is valid JSON text either way.
export const runtime = "nodejs";
