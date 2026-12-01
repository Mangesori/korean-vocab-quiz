import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { type BatchDeps, FILL_CONCURRENCY, generateInBatches, matchProblems, splitWords } from "./batch.ts";

type P = { word: string; from: string };
class ApiError extends Error {
  constructor(public status: number | null) {
    super(`status ${status}`);
  }
}
const W = (n: number) => Array.from({ length: n }, (_, i) => `단어${String(i + 1).padStart(2, "0")}`);
const made = (words: string[], from: string): P[] => words.map((word) => ({ word, from }));
const deps = (over: Partial<BatchDeps<P>> = {}): BatchDeps<P> => ({
  callBatch: (words, _others, i) => Promise.resolve(made(words, `b${i}`)),
  fillWord: (word) => Promise.resolve({ word, from: "fill" }),
  isFatal: (e) => e instanceof ApiError && e.status !== null && e.status >= 400 && e.status < 500 && e.status !== 429,
  isRateLimit: (e) => e instanceof ApiError && e.status === 429,
  ...over,
});
const failOn = (index: number, error: unknown): BatchDeps<P>["callBatch"] => (words, _o, i) =>
  i === index ? Promise.reject(error) : Promise.resolve(made(words, `b${i}`));
const words = (r: { problems: P[] }) => r.problems.map((p) => p.word);

Deno.test("분할: 8개 미만은 한 묶음, 이상은 순서를 유지한 두 묶음, 빈 입력은 없음", () => {
  assertEquals(splitWords(W(7)).map((c) => c.length), [7]);
  assertEquals(splitWords(W(8)).map((c) => c.length), [4, 4]);
  assertEquals(splitWords(W(15)).map((c) => c.length), [8, 7]);
  assertEquals(splitWords(W(15)).flat(), W(15));
  assertEquals(splitWords([]), []);
});

Deno.test("합치기: 늦게 끝난 앞 묶음이 있어도 입력 순서 유지, 다른 묶음 단어를 알려 준다", async () => {
  const seen: string[][] = [];
  const r = await generateInBatches(W(15), deps({
    callBatch: async (ws, others, i) => {
      seen[i] = others;
      await new Promise((res) => setTimeout(res, i === 0 ? 30 : 1));
      return made(ws, `b${i}`);
    },
  }));
  assertEquals(words(r), W(15));
  assertEquals(r.missing, []);
  assertEquals(seen, [W(15).slice(8), W(15).slice(0, 8)]);
});

Deno.test("병렬: 두 묶음 시간은 더해지지 않는다", async () => {
  const t = Date.now();
  await generateInBatches(W(15), deps({
    callBatch: async (ws, _o, i) => {
      await new Promise((res) => setTimeout(res, 200));
      return made(ws, `b${i}`);
    },
  }));
  assertEquals(Date.now() - t < 350, true);
});

Deno.test("빈 입력: 호출 없이 오류", async () => {
  let calls = 0;
  await assertRejects(() => generateInBatches([], deps({ callBatch: () => (calls++, Promise.resolve([])) })));
  assertEquals(calls, 0);
});

Deno.test("한쪽 실패(시간 초과): 나머지를 살리고 빠진 단어를 하나씩 채운다(동시 수 제한)", async () => {
  let active = 0, peak = 0;
  const r = await generateInBatches(W(15), deps({
    callBatch: failOn(0, new ApiError(null)),
    fillWord: async (word) => {
      peak = Math.max(peak, ++active);
      await new Promise((res) => setTimeout(res, 5));
      active--;
      return { word: "모델이 다르게 적음", from: word };
    },
  }));
  assertEquals(words(r), W(15));
  assertEquals(r.problems.map((p) => p.from).slice(7, 9), ["단어08", "b1"]);
  assertEquals(peak, FILL_CONCURRENCY);
  assertEquals(r.fatal, false);
});

Deno.test("채우기도 실패하면 그 단어만 제외", async () => {
  const r = await generateInBatches(W(8), deps({
    callBatch: failOn(1, new Error("JSON 파싱 실패")),
    fillWord: (word) => Promise.resolve(word === "단어06" ? null : { word, from: "fill" }),
  }));
  assertEquals(r.missing, ["단어06"]);
  assertEquals(words(r), W(8).filter((w) => w !== "단어06"));
});

Deno.test("양쪽 실패: 오류를 던지고 하나씩 채우지 않는다(429 > 4xx > 그 밖)", async () => {
  let fills = 0;
  const both = (a: unknown, b: unknown) =>
    generateInBatches(W(15), deps({
      callBatch: (_w, _o, i) => Promise.reject(i === 0 ? a : b),
      fillWord: (word) => (fills++, Promise.resolve({ word, from: "fill" })),
    }));
  await assertRejects(() => both(new ApiError(null), new ApiError(500)), ApiError, "status null");
  await assertRejects(() => both(new ApiError(null), new ApiError(429)), ApiError, "status 429");
  await assertRejects(() => both(new Error("x"), new ApiError(400)), ApiError, "status 400");
  assertEquals(fills, 0);
});

Deno.test("한쪽 400: 성공한 쪽만 돌려주고 채우기 호출을 하지 않는다", async () => {
  let fills = 0;
  const r = await generateInBatches(W(15), deps({
    callBatch: failOn(1, new ApiError(400)),
    fillWord: (word) => (fills++, Promise.resolve({ word, from: "fill" })),
  }));
  assertEquals([fills, r.fatal, r.problems.length, r.missing.length], [0, true, 8, 7]);
});

Deno.test("채우다 429·400을 만나면 남은 단어는 부르지 않는다", async () => {
  for (const status of [429, 400]) {
    let fills = 0;
    const r = await generateInBatches(W(16), deps({
      callBatch: failOn(1, new ApiError(null)),
      fillWord: () => (fills++, Promise.reject(new ApiError(status))),
    }));
    assertEquals([fills, r.fatal, r.problems.length], [FILL_CONCURRENCY, status === 400, 8]);
  }
});

Deno.test("한쪽 응답에 문제가 빠짐: 빠진 단어만 채운다", async () => {
  const asked: string[] = [];
  const r = await generateInBatches(W(15), deps({
    callBatch: (ws, _o, i) => Promise.resolve(made(i === 0 ? ws.slice(0, 6) : ws, `b${i}`)),
    fillWord: (word) => (asked.push(word), Promise.resolve({ word, from: "fill" })),
  }));
  assertEquals(asked, ["단어07", "단어08"]);
  assertEquals(words(r), W(15));
});

Deno.test("짧은 목록은 한 번만 부르고, 빠진 단어만 채운다", async () => {
  let calls = 0;
  const r = await generateInBatches(W(3), deps({
    callBatch: (ws) => (calls++, Promise.resolve(made(ws.slice(0, 2), "b"))),
  }));
  assertEquals([calls, words(r).join()], [1, W(3).join()]);
});

Deno.test("짝짓기: 순서 뒤섞임, 표기 차이, 포함 관계", () => {
  const r = matchProblems(["땅에 닿다", "통", "붓다"], made(["붓다", "한 통 (편지)", "땅에닿다"], "x"));
  assertEquals(r.map((p) => p?.word), ["땅에닿다", "한 통 (편지)", "붓다"]);
});

Deno.test("짝짓기: 중복 단어는 하나씩, 모자라면 빈 자리, 남으면 버림", () => {
  assertEquals(matchProblems(["가다", "가다"], made(["가다"], "x")).map((p) => p?.word), ["가다", undefined]);
  assertEquals(matchProblems(["가다", "오다"], made(["가다", "가다"], "x")).map((p) => p?.word), ["가다", undefined]);
});

Deno.test("짝짓기: 다른 묶음의 단어로 빈 자리를 채우지 않는다", () => {
  const r = matchProblems(["가다", "오다"], made(["가다", "시력"], "x"), ["시력", "근육"]);
  assertEquals(r.map((p) => p?.word), ["가다", undefined]);
});

Deno.test("두 묶음에 같은 단어가 있어도 각자 자기 것을 쓴다", async () => {
  const input = [...W(4), "가다", ...W(4).map((w) => `${w}나`), "가다"];
  const r = await generateInBatches(input, deps());
  assertEquals(words(r), input);
  assertEquals(r.problems.filter((p) => p.word === "가다").map((p) => p.from), ["b0", "b1"]);
});
