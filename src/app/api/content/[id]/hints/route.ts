import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getOrCreateGuestUser, getSessionAppUser } from "@/lib/auth/currentUser";
import { canViewContent } from "@/lib/content/access";
import { planHintReveal } from "@/lib/content/hintAccess";

/**
 * 단계별 힌트 차등 열람: [힌트 1] -> [힌트 2] -> [전체 풀이].
 *
 * GET /api/content/:id/hints?upTo=2
 * Reveals hints 1..upTo in order — a client can't skip ahead to hint 3
 * without having asked for (and been logged viewing) hints 1 and 2 first,
 * so hint usage stays an honest signal for the interest-score formula.
 * 사용자는 쿼리 파라미터가 아니라 세션(비회원은 공용 게스트 계정)에서 결정한다.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: contentId } = await params;
  const upToParam = req.nextUrl.searchParams.get("upTo");
  if (!upToParam) {
    return NextResponse.json({ error: "upTo is required" }, { status: 400 });
  }
  const upTo = Number(upToParam);
  if (!Number.isInteger(upTo) || upTo < 1) {
    return NextResponse.json({ error: "upTo must be a positive integer" }, { status: 400 });
  }

  if (!(await canViewContent(contentId))) {
    return NextResponse.json({ error: "content or hints not found" }, { status: 404 });
  }

  const user = (await getSessionAppUser()) ?? (await getOrCreateGuestUser());

  const hints = await prisma.hint.findMany({
    where: { contentId },
    orderBy: { order: "asc" },
  });
  if (hints.length === 0) {
    return NextResponse.json({ error: "content or hints not found" }, { status: 404 });
  }

  // 이전 단계를 먼저 열람했는지 검사하고, 아직 기록이 없는 대상 힌트만 새로 기록한다.
  const viewed = await prisma.hintView.findMany({
    where: { userId: user.id, hintId: { in: hints.map((h) => h.id) } },
    select: { hintId: true },
  });
  const plan = planHintReveal(
    hints,
    viewed.map((v) => v.hintId),
    upTo,
  );
  if (!plan.allowed) {
    if (plan.reason === "missing") {
      return NextResponse.json({ error: "hint at that order does not exist" }, { status: 404 });
    }
    return NextResponse.json({ error: "이전 힌트를 먼저 열람해야 합니다" }, { status: 409 });
  }
  if (plan.newlyRevealed.length > 0) {
    await prisma.hintView.createMany({
      data: plan.newlyRevealed.map((h) => ({ hintId: h.id, userId: user.id })),
      skipDuplicates: true, // HintView @@unique([hintId, userId])
    });
  }

  return NextResponse.json({
    hints: hints
      .filter((h) => h.order <= upTo)
      .map((h) => ({
        id: h.id,
        order: h.order,
        label: h.label,
        body: h.body,
        isFullSolution: h.isFullSolution,
      })),
  });
}
