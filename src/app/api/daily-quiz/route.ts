import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getOrCreateGuestUser, getSessionAppUser } from "@/lib/auth/currentUser";
import { toPublicAnswerSpec } from "@/lib/grading";

function todayUtcDateOnly(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** GET /api/daily-quiz — today's 3-minute Daily Math Rush. 제출 상태는 세션 사용자 기준으로 조회한다. */
export async function GET() {
  // 쿼리 파라미터 userId 를 그대로 믿으면 타인의 제출 상태를 조회할 수 있다 — 세션에서 결정한다.
  const user = (await getSessionAppUser()) ?? (await getOrCreateGuestUser());

  const quiz = await prisma.dailyQuiz.findUnique({
    where: { date: todayUtcDateOnly() },
    include: {
      problems: {
        orderBy: { order: "asc" },
        include: {
          content: {
            select: { id: true, title: true, body: true, difficulty: true, estimatedSeconds: true, answerKey: true },
          },
        },
      },
    },
  });
  if (!quiz) {
    return NextResponse.json({ error: "no daily quiz scheduled for today" }, { status: 404 });
  }

  const submissions = await prisma.userSubmission.findMany({
    where: { userId: user.id, dailyQuizId: quiz.id },
    select: { contentId: true, isCorrect: true },
  });
  const submissionByContent = new Map(submissions.map((s) => [s.contentId, s.isCorrect]));

  return NextResponse.json({
    id: quiz.id,
    title: quiz.title,
    durationSeconds: quiz.durationSeconds,
    problems: quiz.problems.map((p) => ({
      order: p.order,
      id: p.content.id,
      title: p.content.title,
      body: p.content.body,
      difficulty: p.content.difficulty,
      estimatedSeconds: p.content.estimatedSeconds,
      answerSpec: toPublicAnswerSpec(p.content.answerKey) ?? { kind: "numeric" },
      alreadySubmitted: submissionByContent.has(p.contentId),
      submittedCorrect: submissionByContent.get(p.contentId) ?? null,
    })),
  });
}
