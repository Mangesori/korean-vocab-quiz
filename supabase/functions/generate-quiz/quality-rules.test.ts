import { assert, assertEquals } from "jsr:@std/assert@1";
import { GRAMMAR_ITEMS } from "../_shared/grammar.ts";
import { normalizeHint, parsePartOfSpeech, type PartOfSpeech } from "./hint-normalize.ts";
import blankMissing from "./testdata/blank-missing.json" with { type: "json" };
import { NOUN_GRAMMAR_EXAMPLES } from "./noun-grammar.ts";
import {
  blankCount,
  findRepeatExcess,
  hintKey,
  isBetterRegeneration,
  lengthDeviation,
  normalizeBlank,
  rejectLengthFix,
  rejectRepeatReplacement,
  repairStructure,
  repeatHintCap,
  resolveFixedHint,
  restoreBlank,
  structureIssue,
  tolerantRange,
} from "./quality-rules.ts";

const fill = (p: { sentence: string; answer: string }) => p.sentence.replace("( )", p.answer);
const item = (word: string, answer: string, hint: string, sentence = "( )") => ({ word, answer, hint, sentence });

// ── 상한·반복 ──
Deno.test("상한: 15문제 A2 이상 2번, A1 3번, 많으면 비례", () => {
  assertEquals(repeatHintCap("B1", 15), 2);
  assertEquals(repeatHintCap("A1", 15), 3);
  assertEquals(repeatHintCap("B1", 1), 2);
  assertEquals(repeatHintCap("A2", 16), 3);
  assertEquals(repeatHintCap("C2", 30), 4);
  assertEquals(repeatHintCap("A1", 30), 6);
});

Deno.test("반복: 앞의 것부터 남기고 초과분만, 빈 hint 제외", () => {
  assertEquals(findRepeatExcess(["이/가", "에", "이/가", "이/가", "", "", "", "이/가"], 2), [3, 7]);
  assertEquals(findRepeatExcess(["이/가", "이/가"], 2), []);
});

Deno.test("반복: 이미 재생성한 문제는 고르지 않는다", () => {
  assertEquals(findRepeatExcess(["이/가", "이/가", "이/가", "이/가"], 2, new Set([3])), [1, 2]);
  assertEquals(findRepeatExcess(["이/가", "이/가", "이/가"], 2, new Set([0, 1, 2])), []);
});

Deno.test("반복: 표기만 다른 hint는 같은 것으로 센다", () => {
  assertEquals(findRepeatExcess(["-기 때문에", "기 때문에", "-기때문에"], 2), [2]);
});

Deno.test("반복 키: 같은 문법의 다른 표기는 같은 키", () => {
  const same = (...hs: string[]) => assertEquals(new Set(hs.map(hintKey)).size, 1, hs.join(" / "));
  same("-아서/어서", "-아/어서", "-어서/아서", "-어/아서", "-아서/-어서");
  same("-아야/어야 하다 + 아/어요", "-아/어야 하다 + 아/어요");
  same("-았더니/었더니", "-았/었더니");
  same("을/를 위해(서)", "을/를 위해서");
  same("-(으)ㄴ 것을 보니까", "-(으)ㄴ 걸 보니까");
  assert(hintKey("-아/어서") !== hintKey("-아/어야"));
  assert(hintKey("-아/어요") !== hintKey("-았/었어요"));
  assertEquals(findRepeatExcess(["-아서/어서", "-아/어서", "-아서/어서"], 2), [2]);
});

// ── 빈칸 복원 ──
// 2026-12-01 실제 결과: 모델이 15문제 전부 빈칸 없이 정답을 채운 완성 문장을 냈다.
// (프롬프트를 고치기 전 코드에서도 같은 일이 있었다 — 모델의 간헐적 실수라 코드로 막는다.)
Deno.test("빈칸 복원: 실제 15문제 — 모두 빈칸 1개, 완성 문장 불변", () => {
  assertEquals(blankMissing.length, 15);
  for (const p of blankMissing) {
    assertEquals(blankCount(p.sentence), 0);
    const fixed = restoreBlank(p);
    assert(fixed, p.word);
    assertEquals(blankCount(fixed.sentence), 1);
    assertEquals(fill(fixed), p.sentence);
    assertEquals(structureIssue(fixed, parsePartOfSpeech(fixed.part_of_speech)), null);
    assertEquals(repairStructure(fixed, parsePartOfSpeech(fixed.part_of_speech)), null);
  }
});

const restore = (name: string, sentence: string, answer: string, expected: string | null) =>
  Deno.test(`빈칸 복원: ${name}`, () => assertEquals(restoreBlank({ sentence, answer })?.sentence ?? null, expected));
restore("이미 있으면 그대로", "어제 ( ) 샀어요.", "책을", "어제 ( ) 샀어요.");
restore("() 통일", "어제 () 샀어요.", "책을", "어제 ( ) 샀어요.");
restore("(  ) 통일", "어제 (  ) 샀어요.", "책을", "어제 ( ) 샀어요.");
restore("빈칸이 있고 answer가 또 나와도 빈칸은 건드리지 않음", "더 크고 ( ) 좋아요.", "더", "더 크고 ( ) 좋아요.");
restore("문장 맨 앞", "책을 샀어요.", "책을", "( ) 샀어요.");
restore("문장부호 앞", "어제 책을 샀어요.", "샀어요", "어제 책을 ( ).");
restore("앞 어절의 일부는 세지 않음", "덥더라도 더 걸어요.", "더", "덥더라도 ( ) 걸어요.");
restore("뒤에 글자가 이어지면 복원 안 함", "뒤꿈치에는 상처가 났어요.", "뒤꿈치에", null);
restore("앞이 공백이 아니면 복원 안 함", "새책을 샀어요.", "책을", null);
restore("두 번 나오면 복원 안 함", "책을 사고 책을 읽어요.", "책을", null);
restore("answer가 없으면 복원 안 함", "어제 샀어요.", "책을", null);
restore("빈칸이 두 개면 복원 안 함", "( ) 사고 ( ) 읽어요.", "책을", null);
Deno.test("빈칸 표기 통일", () => assertEquals(normalizeBlank("a（ ）b () c"), "a( )b ( ) c"));

// ── 구조 검사 ──
const issue = (
  name: string,
  word: string,
  answer: string,
  hint: string,
  pos: PartOfSpeech | undefined,
  expected: string | null,
) => Deno.test(`구조: ${name}`, () => assertEquals(structureIssue({ word, answer, hint }, pos), expected));

issue("오히려", "오히려", "오히려 더 피곤해지더라고요", "오히려 + -더라고요", "adverb", "adverb-answer");
issue("활짝(품사 누락)", "활짝", "활짝 핀 걸 보니까", "", undefined, "adverb-answer");
issue("꾸준히가 answer에 없음", "꾸준히", "운동을 해야 건강해질 텐데", "-아/어야 할 텐데(요)", "adverb", "adverb-answer");
issue("부사 정상", "꾸준히", "꾸준히", "", "adverb", null);
issue("발가락을 다칠까 봐", "발가락", "발가락을 다칠까 봐", "을/를 + -(으)ㄹ까 봐", "noun", "noun-predicate");
issue("인스턴트식품만 먹다가는", "인스턴트식품", "인스턴트식품만 먹다가는", "만 + -다가는", "noun", "noun-predicate");
issue("hint는 조사뿐인데 서술어가 붙음", "발가락", "발가락을 다칠까 봐", "을/를", "noun", "noun-predicate");
issue("불규칙적인 정상", "불규칙적", "불규칙적인", "이다 + -(으)ㄴ", "noun", null);
issue("때문에 + 은/는 정상", "감기", "감기 때문에는", "때문에 + 은/는", "noun", null);
issue("동안 + 에 정상", "방학", "방학 동안에", "동안 + 에", "noun", null);
issue("대신 + 에 정상", "커피", "커피 대신에", "대신 + 에", "noun", null);
issue("조사끼리 결합 정상", "학교", "학교에는", "에 + 은/는", "noun", null);
issue("단위 명사 정상", "한 통", "통을", "[단위 명사]+을/를", "noun", null);
issue("못은 동사라 정상", "가다", "못 갔어요", "못 + -았/었어요", "verb", null);
issue("안은 동사라 정상", "먹다", "안 먹어요", "안 + -아/어요", "verb", null);
issue("관용구는 대상 아님", "침을 뱉다", "침을 뱉지는 않았어요", "-지 않다 + 았/었어요", "idiom", null);

// run3: 공백으로 이어진 "조사 + 서술어"
issue("걸음걸이를 보니까", "걸음걸이", "걸음걸이를 보니까", "을/를 보니까", "noun", "noun-predicate");
for (const [word, answer, hint] of [
  ["가격", "가격에 비해서", "에 비해서"], ["환경", "환경에 대해", "에 대해"], ["환경", "환경에 대한", "에 대한"],
  ["대화", "대화를 통해", "을/를 통해"], ["건강", "건강을 위해서", "을/를 위해서"], ["건강", "건강을 위한", "을/를 위한"],
  ["연구", "연구에 따르면", "에 따르면"], ["사고", "사고로 인해", "(으)로 인해"], ["사고", "사고를 계기로", "을/를 계기로"],
  ["버스", "버스보다 더", "보다 더"], ["학생", "학생이 아니에요", "이/가 아니다 + 아/어요"], ["순서", "순서대로", "대로"],
]) issue(`명사에 붙는 문법 유지: ${hint}`, word, answer, hint, "noun", null);

// ── 길이 ──
Deno.test("길이 검사 범위: ±1어절, 3어절 미만은 통과 안 함", () => {
  assertEquals(tolerantRange([8, 11]), [7, 12]);
  assertEquals(tolerantRange([4, 6]), [3, 7]);
  assertEquals(tolerantRange([5, 9]), [4, 10]);
  assertEquals(tolerantRange([3, 5]), [3, 6]);
});

const base = { sentence: "창문을 ( ) 열고 환기를 시켰어요.", answer: "활짝" }; // run3: 5어절
const lf = (name: string, sentence: string, expected: string | null, translation = "I opened it [wide].", orig = base) =>
  Deno.test(`길이 수정: ${name}`, () => assertEquals(rejectLengthFix(orig, { sentence, translation }, [8, 11]), expected));
lf("채택", "방이 답답해서 아침에 일어나자마자 창문을 ( ) 열고 환기를 시켰어요.", null);
lf("빈칸 없음", "방이 답답해서 아침에 창문을 활짝 열고 환기를 시켰어요.", "빈칸이 하나가 아님");
lf("정답 노출", "방이 답답해서 창문을 활짝 열려고 ( ) 열고 환기를 시켰어요.", "정답이 문장에 노출됨");
lf("길이 그대로", "방에서 ( ) 열고 환기를 시켰어요.", "길이가 나아지지 않음");
lf("너무 길어짐", "가 나 다 라 마 바 사 아 자 차 카 ( ) 열고 환기를 시켰어요.", "길이가 나아지지 않음");
lf("번역 대괄호 없음", "방이 답답해서 아침에 창문을 ( ) 열고 환기를 시켰어요.", "번역 대괄호가 한 쌍이 아님", "wide");
lf("번역 대괄호 두 쌍", "방이 답답해서 아침에 창문을 ( ) 열고 환기를 시켰어요.", "번역 대괄호가 한 쌍이 아님", "[a] [b]");
lf("빈칸 뒤 어절 바뀜", "방이 답답해서 아침에 창문을 ( ) 닫고 환기를 시켰어요.", "빈칸 옆 어절이 바뀜");
const end = { sentence: "사춘기가 되면서 얼굴에 ( ).", answer: "여드름이 나기 시작했어요" };
lf("문장 끝 빈칸 채택", "중학교에 들어가고 사춘기가 되면서 얼굴에 ( ).", null, "I [got] acne.", end);
lf("문장 끝 빈칸: 앞 어절 바뀜", "중학교에 들어가고 사춘기가 되면서 이마에 ( ).", "빈칸 옆 어절이 바뀜", "I [got] acne.", end);
lf("문장 끝 빈칸이 가운데로 옮겨짐", "중학교에 들어가서 얼굴에 ( ) 속상해서 울었어요.", "빈칸 옆 어절이 바뀜", "I [got] acne.", end);
lf("한 글자 정답은 낱말 속에 있어도 노출 아님", "날이 덥더라도 창문을 닫으면 어제보다 ( ) 시원해서 좋아요.", null, "[more]", { sentence: "어제보다 ( ) 시원해요.".replace("시원해요", "시원해서 좋아요"), answer: "더" });

// ── 결정적 보정 ──
const repair = (
  name: string,
  pos: PartOfSpeech,
  before: ReturnType<typeof item>,
  after: ReturnType<typeof item>,
) =>
  Deno.test(`보정: ${name}`, () => {
    const fixed = repairStructure(before, pos);
    assertEquals(fixed, after);
    assertEquals(fill(fixed!), fill(before)); // 완성 문장은 바뀌지 않는다
    assertEquals(structureIssue(fixed!, pos), null);
  });

repair(
  "엄지발가락",
  "noun",
  item("엄지발가락", "엄지발가락을 다칠까 봐", "을/를 + -(으)ㄹ까 봐", "문에 ( ) 조심했어요."),
  item("엄지발가락", "엄지발가락을", "을/를", "문에 ( ) 다칠까 봐 조심했어요."),
);
repair(
  "발가락(문장 끝)",
  "noun",
  item("발가락", "발가락을 다칠까 봐", "을/를 + -(으)ㄹ까 봐", "조심했어요, ( )."),
  item("발가락", "발가락을", "을/를", "조심했어요, ( ) 다칠까 봐."),
);
repair(
  "걸음걸이를 보니까(run3)",
  "noun",
  item("걸음걸이", "걸음걸이를 보니까", "을/를 보니까", "할아버지의 ( ) 좀 불편해 보이더라고요."),
  item("걸음걸이", "걸음걸이를", "을/를", "할아버지의 ( ) 보니까 좀 불편해 보이더라고요."),
);
repair(
  "인스턴트식품",
  "noun",
  item("인스턴트식품", "인스턴트식품만 먹다가는", "만 + -다가는", "( ) 건강을 해칠 거예요."),
  item("인스턴트식품", "인스턴트식품만", "만", "( ) 먹다가는 건강을 해칠 거예요."),
);
repair(
  "조사 겹침",
  "noun",
  item("학교", "학교에는 가지만", "에 + 은/는 + -지만", "( ) 재미없어요."),
  item("학교", "학교에는", "에 + 은/는", "( ) 가지만 재미없어요."),
);
repair(
  "오히려",
  "adverb",
  item("오히려", "오히려 더 피곤해지더라고요", "", "쉬었는데 ( )."),
  item("오히려", "오히려", "", "쉬었는데 ( ) 더 피곤해지더라고요."),
);
repair(
  "활짝",
  "adverb",
  item("활짝", "활짝 핀 걸 보니까", "", "꽃이 ( ) 봄이에요."),
  item("활짝", "활짝", "", "꽃이 ( ) 핀 걸 보니까 봄이에요."),
);
repair(
  "꾸준히(문장에 부사가 있으면 그 자리를 다시 뚫는다)",
  "adverb",
  item("꾸준히", "운동을 해야 건강해질 텐데", "-아/어야 할 텐데", "꾸준히 ( ) 걱정이에요."),
  item("꾸준히", "꾸준히", "", "( ) 운동을 해야 건강해질 텐데 걱정이에요."),
);

Deno.test("보정 불가: 부사가 문장에 없으면 그대로 두고 hint도 비우지 않는다", () => {
  const p = item("꾸준히", "운동을 해야 건강해질 텐데", "-아/어야 할 텐데(요)", "매일 ( ) 걱정이에요.");
  assertEquals(repairStructure(p, "adverb"), null);
  assertEquals(structureIssue(p, "adverb"), "adverb-answer");
  assertEquals(normalizeHint(p.word, p.answer, p.hint, "adverb"), "-아/어야 할 텐데");
});

Deno.test("보정 불가: 부사가 두 번 나오거나 빈칸이 하나가 아니면 손대지 않는다", () => {
  assertEquals(repairStructure(item("꾸준히", "운동해야", "", "꾸준히 ( ) 꾸준히 해요."), "adverb"), null);
  assertEquals(repairStructure(item("활짝", "활짝 핀", "", "( ) 꽃 ( )"), "adverb"), null);
});

Deno.test("보정 불가: 명사가 맨 앞이 아니거나 hint 조사와 다르면 손대지 않는다", () => {
  assertEquals(repairStructure(item("발가락", "내 발가락을 다칠까 봐", "을/를 + -(으)ㄹ까 봐"), "noun"), null);
  assertEquals(repairStructure(item("발가락", "발가락이 아플까 봐", "을/를 + -(으)ㄹ까 봐"), "noun"), null);
});

// ── 재생성 결과 ──
Deno.test("재생성 hint: 부사의 빈 hint는 원본으로 되돌리지 않는다", () => {
  assertEquals(resolveFixedHint({ word: "활짝", answer: "활짝", hint: "" }, "-ㄴ 걸 보니까", "adverb"), "");
  assertEquals(resolveFixedHint({ word: "책", answer: "책을", hint: "" }, "을/를", "noun"), "을/를");
  assertEquals(resolveFixedHint({ word: "꾸준히", answer: "운동해야", hint: "-아/어야" }, "x", "adverb"), "-아/어야");
});

Deno.test("길이 벗어난 정도", () => {
  assertEquals([7, 8, 11, 13].map((n) => lengthDeviation(n, [8, 11])), [1, 0, 0, 2]);
});

const ok = { hint: "이/가", emptyHintOk: false, lengthDev: 0, blankOk: true, problems: 0 };
const H = ["이/가", "이/가", "이/가", "에", "에"];

Deno.test("채택: 반복을 줄이면 채택", () => {
  assertEquals(rejectRepeatReplacement(H, 2, 2, ok, { ...ok, hint: "마저" }), null);
});

Deno.test("채택: 거절 조건들", () => {
  const reject = (c: Partial<typeof ok>, hints = H) =>
    rejectRepeatReplacement(hints, 2, 2, ok, { ...ok, hint: "마저", ...c });
  assertEquals(reject({ hint: "이/가" }), "같은 hint");
  assertEquals(reject({ hint: "에" }), "새 hint도 상한 초과");
  assertEquals(reject({ hint: "" }), "hint가 빔");
  assertEquals(reject({ hint: "", emptyHintOk: true }), null);
  assertEquals(reject({ blankOk: false }), "빈칸 없음");
  assertEquals(reject({ lengthDev: 1 }), "길이 악화");
  assertEquals(reject({ problems: 1 }), "구조 악화");
  assertEquals(reject({}, ["이/가", "을/를", "이/가"]), "이미 상한 안으로 해소됨");
});

Deno.test("채택: 병렬 결과가 한 문법으로 몰리면 상한에서 끊긴다", () => {
  const hints = ["이/가", "이/가", "이/가", "이/가", "이/가"];
  const reasons = [2, 3, 4].map((i) => {
    const r = rejectRepeatReplacement(hints, i, 2, ok, { ...ok, hint: "마저" });
    if (!r) hints[i] = "마저";
    return r;
  });
  assertEquals(reasons, [null, null, "새 hint도 상한 초과"]);
});

Deno.test("재생성 채택: 문제가 줄 때만, 빈칸 있는 원본을 빈칸 없는 것으로 바꾸지 않음", () => {
  const bad = { ...ok, problems: 1 };
  assertEquals(isBetterRegeneration(bad, bad, ok), true);
  assertEquals(isBetterRegeneration(bad, bad, bad), false);
  assertEquals(isBetterRegeneration(ok, ok, bad), false);
  assertEquals(isBetterRegeneration({ ...bad, lengthDev: 2 }, { ...bad, lengthDev: 2 }, bad), true);
  assertEquals(isBetterRegeneration({ ...bad, problems: 2 }, ok, bad), false); // 보정한 원본이 더 낫다
  assertEquals(isBetterRegeneration(bad, bad, { ...ok, blankOk: false }), false);
  assertEquals(isBetterRegeneration({ ...bad, blankOk: false }, { ...bad, blankOk: false }, bad), true);
});

// ── 프롬프트 예시 ──
Deno.test("명사 문법 예시: 해당 급수 form만 쓰고 자체 규칙을 지킨다", () => {
  for (const [level, examples] of Object.entries(NOUN_GRAMMAR_EXAMPLES)) {
    for (const e of examples) {
      assert(GRAMMAR_ITEMS.some((g) => g.level === level && g.form === e.form), `${level} ${e.form}`);
      assertEquals(structureIssue(e, "noun"), null);
      assertEquals(normalizeHint(e.word, e.answer, e.hint, "noun"), e.hint);
      assertEquals(blankCount(e.sentence), 1);
      assert(e.answer.startsWith(e.word));
    }
  }
});
