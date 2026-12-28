-- 한 사용자×퀴즈×문제에 제출 1건만 허용 (동시 제출 중복 방지).
-- 적용 전에 기존 중복 행이 있으면 인덱스 생성이 실패한다. 정리 쿼리는 PATCHES.md 참고.
-- CreateIndex
CREATE UNIQUE INDEX "UserSubmission_userId_dailyQuizId_contentId_key" ON "UserSubmission"("userId", "dailyQuizId", "contentId");
