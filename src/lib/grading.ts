import { z } from "zod";
import { compileExpression } from "@/lib/math/evaluate";

const NumericKey = z.object({
  kind: z.literal("numeric"),
  value: z.number(),
  tolerance: z.number().default(0),
});
const ChoiceKey = z.object({
  kind: z.literal("choice"),
  correctOptionId: z.string(),
  options: z.array(z.object({ id: z.string(), text: z.string() })).default([]),
});
const ExpressionKey = z.object({
  kind: z.literal("expression"),
  // normalized-string comparison (whitespace/paren-insensitive) — a stand-in
  // for a real CAS equivalence check (e.g. via a symbolic-math microservice).
  normalized: z.string(),
  raw: z.string().optional(), // 작성자 편집용 원문. 클라이언트에는 나가지 않는다.
});

export const AnswerKey = z.discriminatedUnion("kind", [NumericKey, ChoiceKey, ExpressionKey]);
export type AnswerKey = z.infer<typeof AnswerKey>;

export const SubmittedAnswer = z.union([
  z.object({ kind: z.literal("numeric"), value: z.number() }),
  z.object({ kind: z.literal("choice"), optionId: z.string() }),
  z.object({ kind: z.literal("expression"), raw: z.string().max(200) }),
]);
export type SubmittedAnswer = z.infer<typeof SubmittedAnswer>;

/** What the client may see about a problem's answer format — never the answer itself. */
export type PublicAnswerSpec =
  | { kind: "numeric" }
  | { kind: "choice"; options: { id: string; text: string }[] }
  | { kind: "expression" };

export function toPublicAnswerSpec(rawKey: unknown): PublicAnswerSpec | null {
  const key = AnswerKey.safeParse(rawKey);
  if (!key.success) return null;
  switch (key.data.kind) {
    case "numeric":
      return { kind: "numeric" };
    case "choice":
      return { kind: "choice", options: key.data.options };
    case "expression":
      return { kind: "expression" };
  }
}

export function gradeAnswer(rawKey: unknown, rawSubmitted: unknown): boolean {
  const key = AnswerKey.safeParse(rawKey);
  const submitted = SubmittedAnswer.safeParse(rawSubmitted);
  if (!key.success || !submitted.success) return false;
  if (key.data.kind !== submitted.data.kind) return false;

  switch (key.data.kind) {
    case "numeric":
      return (
        submitted.data.kind === "numeric" &&
        Math.abs(submitted.data.value - key.data.value) <= key.data.tolerance
      );
    case "choice":
      return submitted.data.kind === "choice" && submitted.data.optionId === key.data.correctOptionId;
    case "expression": {
      if (submitted.data.kind !== "expression") return false;
      // 키 원문(raw)이 있으면 그것을 기준으로 비교한다 — 예전 저장본의 normalized 는 괄호를 지운
      // 값이라 문자열 비교 기준으로 쓰면 "2x+1" 같은 오답이 "2(x+1)" 의 정답으로 통과한다.
      const keySource = key.data.raw ?? key.data.normalized;
      if (normalizeExpression(submitted.data.raw) === normalizeExpression(keySource)) return true;
      return expressionsEquivalent(keySource, submitted.data.raw);
    }
  }
}

/**
 * 문자열 정규화. 괄호는 **지우지 않는다** — 괄호는 식의 의미를 바꾸므로
 * `2(x+1)` 과 `2x+1` 을 같게 만들면 안 된다. 공백·LaTeX 꾸밈만 걷어낸다.
 */
export function normalizeExpression(raw: string): string {
  return raw
    .replace(/\\left|\\right/g, "")
    .replace(/\\cdot|\\times/g, "*")
    .replace(/\\div/g, "/")
    .replace(/[{}]/g, "")
    .replace(/[−–]/g, "-")
    .replace(/[×·⋅]/g, "*")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/** 수치 동치 비교에 쓰는 표본점. 음수·양수·0 이 아닌 값을 섞어 부호 오류까지 잡는다. */
const SAMPLE_X_VALUES = [0.37, 1.23, 2.61, -0.83, -2.37, 4.19, 7.31];
const EQUIVALENCE_TOLERANCE = 1e-6;
const MIN_VALID_SAMPLES = 3;

/**
 * 두 대수식을 같은 함수로 볼 수 있는지 판정한다.
 * 1) 정규화 문자열이 같으면 즉시 동치.
 * 2) evaluate.ts 파서로 각각 컴파일해 표본점 x 에서 값이 모두 같으면 동치
 *    (`2(x+1)` ↔ `2x+2`, `(x+1)^2` ↔ `x^2+2x+1`, `x^2-1` ↔ `(x-1)(x+1)`).
 * 3) 파싱 실패·변수 x 외의 문자 등으로 비교할 표본이 부족하면 false (문자열 비교로 폴백).
 */
export function expressionsEquivalent(a: string, b: string): boolean {
  const na = normalizeExpression(a);
  const nb = normalizeExpression(b);
  if (na === nb) return true;

  let evalA: (scope: Record<string, number>) => number;
  let evalB: (scope: Record<string, number>) => number;
  try {
    evalA = compileExpression(na);
    evalB = compileExpression(nb);
  } catch {
    return false;
  }

  let compared = 0;
  for (const x of SAMPLE_X_VALUES) {
    const va = evaluateAt(evalA, x);
    const vb = evaluateAt(evalB, x);
    if (va === null || vb === null) continue;
    const scale = Math.max(1, Math.abs(va), Math.abs(vb));
    if (Math.abs(va - vb) > EQUIVALENCE_TOLERANCE * scale) return false;
    compared++;
  }
  return compared >= MIN_VALID_SAMPLES;
}

function evaluateAt(fn: (scope: Record<string, number>) => number, x: number): number | null {
  try {
    const value = fn({ x });
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
