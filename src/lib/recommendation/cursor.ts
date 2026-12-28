export interface RankedCursorItem {
  contentId: string;
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * 랭킹된 후보 목록에서 cursor 다음 페이지를 잘라낸다.
 *
 * 커서 콘텐츠가 후보에서 사라졌으면(최근 열람 제외·삭제·랭킹 변동) 예전처럼
 * findIndex === -1 → 0 으로 돌아가 첫 페이지를 다시 주지 않고, 빈 페이지(다음 커서 없음)로
 * 끝낸다 — 무한 스크롤에서 1페이지 카드가 중복으로 다시 나오지 않도록.
 */
export function pageAfterCursor<T extends RankedCursorItem>(
  ranked: T[],
  limit: number,
  cursor?: string,
): CursorPage<T> {
  let startIndex = 0;
  if (cursor) {
    const cursorIndex = ranked.findIndex((r) => r.contentId === cursor);
    if (cursorIndex === -1) return { items: [], nextCursor: null };
    startIndex = cursorIndex + 1;
  }
  const items = ranked.slice(startIndex, startIndex + limit);
  return {
    items,
    nextCursor: items.length === limit ? items[items.length - 1].contentId : null,
  };
}
