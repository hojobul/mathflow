import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getOrCreateGuestUser, getSessionAppUser } from "@/lib/auth/currentUser";
import { gradeAnswer } from "@/lib/grading";

// userId 는 본문에서 받지 않는다 — 로그인 세션(비회원은 공용 게스트 계정)에서 서버가 결정한다.
// 예전처럼 본문의 userId 를 믿으면 타인 명의로 제출해 그 사람의 시도를 잠글 수 있었다(IDOR).
const SubmitBody = z.object({
  dailyQuizId: z.string(),
  contentId: z.string(),
  answer: z.unknown(),
  timeTakenMs: z.number().int().nonnegative(),
});

/**
 * POST /api/daily-quiz/submit
 * Grades one Daily Math Rush problem and returns the "상위 N%만 맞힌 문제"
 * feedback: the fraction of this quiz's participants who answered this
 * specific problem correctly.
 */
export async function POST(req: NextRequest) {
  const [parsed, sessionUser] = await Promise.all([
    req
      .json()
      .catch(() => null)
      .then((json) => SubmitBody.safeParse(json)),
    getSessionAppUser(),
  ]);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }
  const { dailyQuizId, contentId, answer, timeTakenMs } = parsed.data;

  // DailyQuizProblem has no (dailyQuizId, contentId) compound-unique index
  // (only (dailyQuizId, order)), so look the pair up with findFirst.
  const linked = await prisma.dailyQuizProblem.findFirst({ where: { dailyQuizId, contentId } });
  if (!linked) {
    return NextResponse.json({ error: "problem is not part of this quiz" }, { status: 404 });
  }

  const user = sessionUser ?? (await getOrCreateGuestUser());
  const key = { userId: user.id, dailyQuizId, contentId };

  const existing = await prisma.userSubmission.findUnique({ where: { userId_dailyQuizId_contentId: key } });
  if (existing) {
    const stats = await problemCorrectRate(dailyQuizId, contentId);
    return NextResponse.json({ isCorrect: existing.isCorrect, alreadySubmitted: true, ...stats });
  }

  const content = await prisma.content.findUnique({ where: { id: contentId }, select: { answerKey: true } });
  const isCorrect = gradeAnswer(content?.answerKey, answer);

  let savedIsCorrect = isCorrect;
  let alreadySubmitted = false;
  try {
    await prisma.userSubmission.create({
      data: { ...key, answer: answer as object, isCorrect, timeTakenMs },
    });
  } catch (err) {
    // 동시에 들어온 두 번째 제출은 유니크 제약 @@unique([userId, dailyQuizId, contentId]) 에 걸린다
    // → 먼저 저장된 결과를 그대로 돌려준다.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const raced = await prisma.userSubmission.findUnique({ where: { userId_dailyQuizId_contentId: key } });
      if (!raced) throw err;
      savedIsCorrect = raced.isCorrect;
      alreadySubmitted = true;
    } else {
      throw err;
    }
  }

  const stats = await problemCorrectRate(dailyQuizId, contentId);
  return NextResponse.json({ isCorrect: savedIsCorrect, alreadySubmitted, ...stats });
}

async function problemCorrectRate(dailyQuizId: string, contentId: string) {
  const [total, correct] = await Promise.all([
    prisma.userSubmission.count({ where: { dailyQuizId, contentId } }),
    prisma.userSubmission.count({ where: { dailyQuizId, contentId, isCorrect: true } }),
  ]);
  const percentCorrect = total > 0 ? Math.round((correct / total) * 100) : 100;
  return {
    percentCorrect,
    message: percentCorrect <= 50 ? `상위 ${Math.max(1, percentCorrect)}%만 맞힌 문제` : `정답률 ${percentCorrect}%`,
  };
}
