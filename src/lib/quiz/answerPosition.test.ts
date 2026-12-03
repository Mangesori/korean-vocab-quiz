// 실행: npx tsx --test src/lib/quiz/answerPosition.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { findAnswerIndex } from "./answerPosition";

test("앞 단어 속의 같은 글자를 건너뛰고 어절 시작을 고른다", () => {
  const s = "날씨가 덥더라도 더 열심히 해요";
  assert.equal(findAnswerIndex(s, "더"), s.indexOf(" 더 ") + 1);
});

test("문장 맨 앞 어절도 어절 시작으로 본다", () => {
  assert.equal(findAnswerIndex("잘 먹었어요", "잘"), 0);
});

test("어절 시작에 없으면 기존 indexOf로 되돌린다", () => {
  const s = "도와주면 도와줘요";
  assert.equal(findAnswerIndex(s, "와주"), s.indexOf("와주"));
});

test("정답이 여러 어절에 있으면 첫 어절 시작을 고른다", () => {
  assert.equal(findAnswerIndex("더 좋고 더 싸요", "더"), 0);
});

test("없거나 빈 정답은 -1", () => {
  assert.equal(findAnswerIndex("안녕하세요", "더"), -1);
  assert.equal(findAnswerIndex("안녕하세요", ""), -1);
});
