-- 같은 사용자×힌트의 중복 열람 기록을 1행으로 정리(가장 이른 viewedAt 유지)한 뒤
-- @@index([hintId, userId]) 를 @@unique([hintId, userId]) 로 바꾼다.

-- 중복 정리
DELETE FROM "HintView" a
USING "HintView" b
WHERE a."hintId" = b."hintId"
  AND a."userId" = b."userId"
  AND (a."viewedAt" > b."viewedAt" OR (a."viewedAt" = b."viewedAt" AND a."id" > b."id"));

-- DropIndex
DROP INDEX "HintView_hintId_userId_idx";

-- CreateIndex
CREATE UNIQUE INDEX "HintView_hintId_userId_key" ON "HintView"("hintId", "userId");
