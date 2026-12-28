export interface HintOrder {
  id: string;
  order: number;
}

export type HintRevealPlan =
  | { allowed: true; newlyRevealed: HintOrder[] }
  | { allowed: false; reason: "missing" | "out_of_order" };

/**
 * "힌트는 순서대로만" 규칙. 라우트에서 분리한 순수 함수라 DB 없이 검증할 수 있다.
 *
 * - hints: 이 콘텐츠의 힌트 전체(순서 무관).
 * - viewedHintIds: 이 사용자가 이미 열람한 hintId 들(HintView 행).
 * - upTo: 이번에 열람하려는 단계(1부터).
 *
 * upTo 보다 앞선 모든 힌트를 이미 열람했을 때만 허용하고, 아직 열람 기록이 없는
 * 대상 힌트만 newlyRevealed 로 돌려준다(같은 단계를 반복 호출해도 행이 늘지 않는다).
 */
export function planHintReveal(hints: HintOrder[], viewedHintIds: Iterable<string>, upTo: number): HintRevealPlan {
  const viewed = new Set(viewedHintIds);
  const target = hints.filter((h) => h.order === upTo);
  if (target.length === 0) return { allowed: false, reason: "missing" };
  const unseenPrevious = hints.filter((h) => h.order < upTo && !viewed.has(h.id));
  if (unseenPrevious.length > 0) return { allowed: false, reason: "out_of_order" };
  return { allowed: true, newlyRevealed: target.filter((h) => !viewed.has(h.id)) };
}
