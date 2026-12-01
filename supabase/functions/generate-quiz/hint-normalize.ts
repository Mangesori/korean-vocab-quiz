// hint 코드 단계 자동 보정. AI가 만든 hint를 서버에서 결정적(순수 문자열 처리)으로 고친다.
// 재생성(Claude 재호출)을 늘리지 않기 위한 장치이며 부수효과가 없어 단위 테스트가 가능하다.

import { GRAMMAR_ITEMS } from "../_shared/grammar.ts";

/** 모델이 함께 내는 품사. 서버 내부 검사용이며 클라이언트 응답·저장 데이터에는 내보내지 않는다. */
export const PARTS_OF_SPEECH = ["noun", "verb", "adjective", "adverb", "idiom", "other"] as const;
export type PartOfSpeech = (typeof PARTS_OF_SPEECH)[number];

/** 모델 출력값 검증. 구조화 출력이 실패해 엉뚱한 값이 와도 undefined로 안전하게 떨어진다. */
export function parsePartOfSpeech(value: unknown): PartOfSpeech | undefined {
  return PARTS_OF_SPEECH.find((p) => p === value);
}

// 조사 한 글자 → 이중 표기. 정답이 은/는 vs 이/가 중 어느 쪽인지가 힌트로 새지 않게 한다.
const PARTICLE_PAIRS: Record<string, string> = {
  "이": "이/가", "가": "이/가",
  "은": "은/는", "는": "은/는",
  "을": "을/를", "를": "을/를",
  "과": "과/와", "와": "과/와",
  "으로": "(으)로", "로": "(으)로",
};

// 부사 판정은 이 명시적 목록으로만 한다(글자 수로 추정하면 "때문에", "동안", "대신" 같은
// 문법 표기를 부사로 오인해 지운다).
// - "못"·"안"은 A1 문법 항목(안 부정/못 불가능)이라 넣지 않는다 — 절대 지우면 안 된다.
// - "같이"는 A2 조사("처럼&같이")와 겹쳐서 넣지 않는다.
const ADVERBS = new Set([
  "오히려", "활짝", "하도", "너무", "정말", "아주", "매우", "꼭", "다시", "이미", "벌써",
  "계속", "자주", "항상", "가끔", "더", "덜", "잘", "많이", "조금", "좀", "훨씬",
  "제일", "가장", "특히", "결국", "갑자기", "금방", "곧", "아직", "여전히", "일찍", "빨리",
  "천천히", "열심히", "함께", "혼자", "거의", "전혀", "별로", "그냥", "막", "방금",
  "먼저", "나중에", "드디어", "마침내", "역시", "점점", "푹", "꽉", "확", "딱",
]);

export function isListedAdverb(word: string): boolean {
  return ADVERBS.has(word.trim());
}

/**
 * answer에 word가 독립된 어절로 들어 있는지. 부사 문제인데 answer에 부사가 빠져 있으면(서술어가
 * 정답이면) hint를 비우는 순간 풀 수 없는 문제가 되므로, 부사 hint를 비우기 전에 확인한다.
 */
export function answerHasWord(word: string, answer: string): boolean {
  const w = (word || "").trim();
  return w.length > 0 && (answer || "").trim().split(/\s+/).some((t) => t.startsWith(w));
}

/** hint를 "+"로 나눈 조각들. */
export function splitHint(hint: string): string[] {
  return hint.split("+").map((s) => s.trim()).filter(Boolean);
}

/** 명사에 직접 붙는 조사 표기 → 실제로 문장에 나타나는 형태들. */
const PARTICLE_SURFACES = new Map<string, string[]>([
  ["이/가", ["이", "가"]], ["가/이", ["이", "가"]], ["이", ["이"]], ["가", ["가"]],
  ["은/는", ["은", "는"]], ["는/은", ["은", "는"]], ["은", ["은"]], ["는", ["는"]],
  ["을/를", ["을", "를"]], ["를/을", ["을", "를"]], ["을", ["을"]], ["를", ["를"]],
  ["과/와", ["과", "와"]], ["와/과", ["과", "와"]], ["과", ["과"]], ["와", ["와"]],
  ["(으)로", ["으로", "로"]], ["으로", ["으로"]], ["로", ["로"]],
  ["(이)나", ["이나", "나"]], ["(이)라도", ["이라도", "라도"]],
  ["에", ["에"]], ["에서", ["에서"]], ["에게", ["에게"]], ["한테", ["한테"]], ["께", ["께"]],
  ["도", ["도"]], ["만", ["만"]], ["의", ["의"]], ["하고", ["하고"]],
  ["부터", ["부터"]], ["까지", ["까지"]], ["보다", ["보다"]], ["처럼", ["처럼"]], ["마다", ["마다"]],
  ["밖에", ["밖에"]], ["조차", ["조차"]], ["마저", ["마저"]],
]);

/** 조사 표기가 아니면 undefined. */
export function particleSurfaces(label: string): string[] | undefined {
  return PARTICLE_SURFACES.get(label);
}

// "-" 없이 쓰인 종결어미 조각("을/를 + 아/어요"). "-"로 시작하는 문형과 같게 본다.
const BARE_ENDING_PART = /^(?:[아어]\/[어아]요|았\/었어요|었\/았어요|습니다|ㅂ니다\/습니다|습니다\/ㅂ니다)$/;

export function isPredicatePart(part: string): boolean {
  return part.startsWith("-") || BARE_ENDING_PART.test(part);
}

/** hint가 "조사 + -문형"으로 합쳐졌는지. "에 + 은/는"(조사끼리)·"때문에 + 은/는"은 아니다. */
export function isParticleGrammarMixed(hint: string): boolean {
  const parts = splitHint(hint);
  if (parts.length < 2 || !particleSurfaces(parts[0])) return false;
  return parts.slice(1).some(isPredicatePart);
}

// 명사+인(관형형)을 적는 여러 표기: "-(으)ㄴ", "-ㄴ", "이다 + -ㄴ", "-적 + 이다 + -ㄴ(관형사형)".
const NOUN_ADNOMINAL = /^(?:-적\s*\+\s*)?(?:이다\s*\+\s*)?-(?:\(으\))?ㄴ(?:\s*\(관형사형\))?$/;

// 받침에 따라 갈리는 "-(으)ㄹ…" 어미를 한쪽(-을/-ㄹ)만 적은 확실한 형태. 뒤에 오는 말까지 봐야
// 목적격 조사("-을/를 통해")나 애매한 "-을" 단독과 구분된다. "-는"·"-은" 등은 건드리지 않는다.
const SINGLE_EUL_ENDING =
  /(^|\+\s*)-(?:을|ㄹ)(?=(?:까|게|걸|래|지|수록|텐데|테니)| ?(?:것|거(?:예요|라|$|\s)|수(?=$|\s|있|없|밖)|때(?=$|\s|마다|부터|는)|줄|뻔|텐데|테니|정도|만하|리가|뿐|겸|셈|모양|지경|법하))/g;

// grammar.ts form에서 설명 괄호("(이유)")와 앞 "-"를 뗀 표기. "-(으)ㄴ"의 "(으)"는 남긴다.
const bareForm = (form: string) =>
  form.replace(/\((?!으\)|이\)|서\)|해서\)|가\)|까\)|요\))[^)]*\)/g, "").replace(/^-/, "").trim();
const compactForm = (form: string) =>
  bareForm(form).replace(/\s+/g, "").replace(/[아어]([가-힣]*)\/-?[아어]\1/g, "아/어$1");

/** grammar.ts에 "-"로 시작하는 어미로 실린 표기들("아/어서", "지만" …). */
const LISTED_ENDINGS = new Set(
  GRAMMAR_ITEMS.filter((g) => g.form.startsWith("-")).map((g) => compactForm(g.form)),
);

/** grammar.ts의 관형형 어미 뒤 의존 구성("덕분에", "것 같다", "정도로" …). */
const ADNOMINAL_TAILS = new Set(
  GRAMMAR_ITEMS.flatMap((g) => {
    const m = g.form.match(/^-(?:\(으\)ㄴ\/는|\(으\)ㄴ|\(으\)ㄹ|는) (.+)$/);
    return m && !/[A-Z[\]/]/.test(m[1]) ? [bareForm(m[1])] : [];
  }),
);
const ADNOMINAL_ENDINGS = new Set(["-(으)ㄴ", "-는", "-(으)ㄹ"]);

/** "-(으)ㄴ + 덕분에" → "-(으)ㄴ 덕분에". grammar.ts에 있는 의존 구성일 때만 합친다. */
function mergeAdnominal(hint: string): string {
  const parts = splitHint(hint);
  const merged: string[] = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && ADNOMINAL_ENDINGS.has(prev) && ADNOMINAL_TAILS.has(part)) {
      merged[merged.length - 1] = `${prev} ${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged.length === parts.length ? hint : merged.join(" + ");
}

/**
 * hint "-는 걸 보니까" + answer "여드름이 난 걸 보니까" → "-(으)ㄴ 걸 보니까".
 * answer에서 그 의존명사 바로 앞 글자가 "는"이 아닌 ㄴ 받침 글자일 때만 고친다. "던"(-던 걸)은
 * 다른 문법이고, 의존명사가 여러 번 나오면 어느 것인지 알 수 없어 그대로 둔다.
 */
function fixAdnominalTense(hint: string, answer: string): string {
  const m = hint.match(/^-는 (\S+)/);
  if (!m) return hint;
  const noun = m[1].startsWith("것을") ? "걸" : m[1];
  const text = answer.replace(/것을/g, "걸");
  const hits = text.split(` ${noun}`);
  if (hits.length !== 2) return hint;
  const last = hits[0].slice(-1);
  const isNieun = /[가-힣]/.test(last) && (last.charCodeAt(0) - 0xac00) % 28 === 4;
  return isNieun && last !== "는" && last !== "던" ? hint.replace(/^-는/, "-(으)ㄴ") : hint;
}

/**
 * hint를 보정해 돌려준다(위에서부터 우선).
 *  1. 부사 → "" (품사가 adverb이고 answer에 그 부사가 있거나, 부사 목록의 word가 answer와 똑같거나
 *     hint 앞에 "<word> + …"로 붙은 경우)
 *  2. 조사 단일형 → 이중 표기
 *  3. 명사+인(관형형)의 "-(으)ㄴ" → "이다 + -(으)ㄴ"
 *  4. 앞쪽에 낀 word 자신("땅에 닿다 + -을까 봐")·부사("하도 + -아/어서") 제거
 *  5. "-을까"처럼 한쪽만 적은 "-(으)ㄹ" 계열 통일
 *  6. 한쪽만 적은 종결어미("+ 아요", "+ 었어요")·"-아지다/어지다" 통일
 *  7. "이다 + 아서/어서"의 빠진 "-", "-(으)ㄴ + 덕분에"처럼 끊어 적은 의존 구성 통일
 *  8. 동사 관형형 시제: answer가 "난 걸"인데 hint가 "-는 걸 …"이면 "-(으)ㄴ 걸 …"(글자로 확실할 때만)
 *  9. "(요)" → 정답이 요로 끝나면 "요", 아니면 삭제
 * "조사 + 문형" 혼합은 여기서 고치지 않는다 — 문장까지 함께 옮겨야 하므로 quality-rules.ts가 맡는다.
 */
export function normalizeHint(
  word: string,
  answer: string,
  hint: string,
  pos?: PartOfSpeech,
): string {
  if (pos === "adverb" && answerHasWord(word, answer)) return "";
  if (!hint || !hint.trim()) return hint;

  const w = (word || "").trim();
  const ans = (answer || "").trim();
  let result = hint.trim();

  // 부사 그대로가 정답이면 어떤 hint("부사 그대로" 등)도 문법이 아니다.
  if (w && ans === w && (/^부사/.test(result) || (pos !== "noun" && isListedAdverb(w)))) return "";

  const lead = result.match(/^([^\s+]+)\s*\+\s*(.+)$/);
  if (lead && lead[1] === w && isListedAdverb(w) && answerHasWord(w, ans)) return "";

  if (Object.prototype.hasOwnProperty.call(PARTICLE_PAIRS, result)) {
    return PARTICLE_PAIRS[result];
  }

  if (NOUN_ADNOMINAL.test(result) && w && !w.endsWith("다") && ans === `${w}인`) {
    return "이다 + -(으)ㄴ";
  }

  // "○○적으로"는 조사 (으)로일 뿐 "이다"의 활용이 아니다.
  if (/적$/.test(w) && ans === `${w}으로` && /^이다\s*\+\s*-?\(으\)로$/.test(result)) return "(으)로";

  // word 자신(또는 관용구의 뒷부분 "에 닿다")은 학생에게 이미 보이는 정보라 문법이 아니다. "못"·"안"은 문법 항목이므로 남긴다.
  const plus = result.indexOf("+");
  const first = plus > 0 ? result.slice(0, plus).trim() : "";
  const isWordTail = first.length >= 2 && first.endsWith("다") && first !== "이다" && w.endsWith(first);
  if (plus > 0 && ((first === w && w !== "못" && w !== "안") || isWordTail)) {
    result = result.slice(plus + 1).trim();
  } else if (lead && isListedAdverb(lead[1])) {
    result = lead[2].trim();
  }

  result = result
    .replace(SINGLE_EUL_ENDING, "$1-(으)ㄹ")
    // "-지 않다 + (으)ㄹ까 봐"처럼 "-"가 빠진 어미("(으)로"는 조사라 해당 없음).
    .replace(/(^|\+\s*)\(으\)(?=[ㄹㄴ])/g, "$1-(으)");

  result = result
    .replace(/\+\s*-?(?:아요|어요)$/, "+ 아/어요")
    .replace(/\+\s*-?(?:았어요|었어요)$/, "+ 았/었어요")
    .replace(/-(?:아지다\/-?어지다|어지다\/-?아지다)/, "-아/어지다");

  // "이다 + 아서/어서"처럼 "-"가 빠진 어미(종결형 "아/어요"는 원래 "-" 없이 적는다).
  const copula = result.match(/^이다\s*\+\s*([^-+\s][^+]*)$/);
  if (copula && !isPredicatePart(copula[1].trim()) && LISTED_ENDINGS.has(compactForm(copula[1]))) {
    result = `이다 + -${copula[1].trim()}`;
  }
  result = mergeAdnominal(result);

  // "학생인 걸"(명사+이다)은 동사 활용이 아니므로 "다"로 끝나는 word만 본다.
  if (w.endsWith("다") && pos !== "noun") result = fixAdnominalTense(result, ans);

  const yo = result.match(/^(.*)\(요\)(\?)?$/);
  if (yo) {
    const endsWithYo = ans.replace(/[.!?。！？\s]+$/, "").endsWith("요");
    result = `${yo[1].trimEnd()}${endsWithYo ? "요" : ""}${yo[2] ?? ""}`;
  }

  return result;
}

/** problems 배열의 hint를 제자리에서 보정하고 로그를 남긴다. */
export function normalizeProblemHints(
  problems: { id: string; word: string; answer: string; hint: string }[],
  posById: ReadonlyMap<string, PartOfSpeech | undefined>,
): void {
  for (const p of problems) {
    const before = p.hint ?? "";
    const after = normalizeHint(p.word, p.answer, before, posById.get(p.id));
    if (after !== before) {
      console.log(`[hint-normalize] "${p.word}": "${before}"→"${after}"`);
      p.hint = after;
    }
  }
}
