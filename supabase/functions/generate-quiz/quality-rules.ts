// 빈칸 문제의 구조·반복 검사와 결정적 보정. 네트워크 호출이 없는 순수 함수만 둔다
// (Claude 재호출은 index.ts의 fixLowQualityProblems가 한다).
import {
  answerHasWord,
  isListedAdverb,
  isParticleGrammarMixed,
  isPredicatePart,
  particleSurfaces,
  type PartOfSpeech,
  splitHint,
} from "./hint-normalize.ts";
import { GRAMMAR_ITEMS } from "../_shared/grammar.ts";

export interface BlankItem {
  word: string;
  answer: string;
  sentence: string;
  hint: string;
}

// ── 같은 hint 반복 ────────────────────────────────────────────────────

/**
 * 한 번의 호출(문제 n개)에서 같은 hint를 쓸 수 있는 최대 횟수.
 * 15문제 기준 A2 이상 2번, A1 3번(A1은 문법 목록이 짧다). 문제가 더 많으면 비례해 늘린다.
 * 모르는 급수는 다른 코드와 마찬가지로 A1로 본다.
 */
export function repeatHintCap(difficulty: string, problemCount: number): number {
  const base = ["A2", "B1", "B2", "C1", "C2"].includes(difficulty) ? 2 : 3;
  return Math.max(base, Math.ceil((problemCount * base) / 15));
}

/**
 * 반복을 셀 때의 비교 키. 같은 문법의 표기 차이만 흡수하고 화면 표기는 바꾸지 않는다:
 * 공백, 앞 "-", 와/과 순서, "아서/어서"·"어/아서" → "아/어서", "위해(서)" → "위해서". 빈 hint는 "".
 */
export function hintKey(hint: string): string {
  const compact = (hint || "")
    .replace(/\s+/g, "")
    .replace(/^-/, "")
    .replace(/[아어]([가-힣]*)\/-?[아어]\1/g, "아/어$1")
    .replace(/[았었]([가-힣]*)\/-?[았었]\1/g, "았/었$1")
    .replace(/\(서\)/g, "서")
    .replace(/것을/g, "걸");
  return compact === "와/과" ? "과/와" : compact;
}

/** hint별 사용 횟수. 빈 hint(부사)는 세지 않는다. */
export function countHints(hints: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const h of hints) {
    const key = hintKey(h);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * 상한을 넘긴 hint 중 다시 만들 문제의 인덱스(오름차순).
 * 앞의 것부터 남기고 초과분만 뒤에서 고른다. locked(이미 한 번 재생성한 문제)는 고르지 않는다.
 */
export function findRepeatExcess(
  hints: string[],
  cap: number,
  locked: ReadonlySet<number> = new Set(),
): number[] {
  const groups = new Map<string, number[]>();
  hints.forEach((h, i) => {
    const key = hintKey(h);
    if (key) groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  const excess: number[] = [];
  for (const indices of groups.values()) {
    const surplus = indices.length - cap;
    if (surplus > 0) excess.push(...indices.filter((i) => !locked.has(i)).slice(-surplus));
  }
  return excess.sort((a, b) => a - b);
}

// ── 구조 검사 ─────────────────────────────────────────────────────────

export type StructureIssue = "adverb-answer" | "noun-predicate";

/** 부사 문제로 볼지. 품사 판정을 우선하고, 품사가 빗나간 경우만 명시적 부사 목록으로 보완한다. */
export function isAdverbItem(word: string, answer: string, pos?: PartOfSpeech): boolean {
  if (pos === "adverb") return true;
  if (pos === "noun" || !isListedAdverb(word)) return false;
  return !pos || pos === "other" || answer.trim().startsWith(`${word.trim()} `);
}

function isNounItem(word: string, answer: string, pos?: PartOfSpeech): boolean {
  if (pos) return pos === "noun";
  return !word.trim().endsWith("다") && !isAdverbItem(word, answer, pos);
}

// grammar.ts에서 조사로 시작해 띄어 쓴 말이 이어지는, 명사에 붙는 문법("을/를 위해(서)", "에 비해(서)" …).
const stemOf = (s: string) => s.replace(/^(?:-|N)/, "").replace(/\(서\)|\(해서\)/g, "").replace(/ N$/, "").trim();
const ATTACHED_PARTICLE_GRAMMAR = GRAMMAR_ITEMS.map((g) => stemOf(g.form)).filter((form) => {
  const m = form.match(/^(\S+)\s/);
  return !!m && !!particleSurfaces(m[1]);
});
// 위 문법의 활용형("에 대한", "을/를 위한", "에 따르면"). 목록에는 대표형만 실려 있다.
const ATTACHED_VERB = /^(?:(?:대|위|비|통|관|의|인|한)(?:해|한|하여|하면)|따라|따르면|따른)/;

/** "을/를 보니까"처럼 조사 뒤에 서술어를 띄어 이어 쓴 hint 조각이면 그 조사를, 아니면 null. */
function spacedPredicateParticle(part: string): string | null {
  const m = part.match(/^(\S+)\s+(\S.*)$/);
  if (!m || !particleSurfaces(m[1])) return null;
  const stem = stemOf(part);
  if (ATTACHED_VERB.test(m[2]) || ATTACHED_PARTICLE_GRAMMAR.some((g) => stem.startsWith(g))) return null;
  return m[1];
}

/**
 * answer를 "word+조사"와 그 뒤에 띄어 쓴 나머지로 나눈다. 조사는 hint에 적힌 것과 일치해야 한다.
 * hint가 조사만이거나 "조사 + -문형", "을/를 보니까"(조사+서술어)일 때만 나눈다 — "때문에"처럼 명사에 직접 붙는 문법은
 * 조사 표기가 아니므로 건드리지 않는다.
 */
function splitNounAnswer(
  word: string,
  answer: string,
  hint: string,
): { head: string; rest: string; particleHint: string } | null {
  const w = word.trim();
  const ans = answer.trim();
  if (!w || !ans.startsWith(w)) return null;

  const parts = splitHint(hint);
  const firstOther = parts.findIndex((p) => !particleSurfaces(p));
  const particles = firstOther === -1 ? parts : parts.slice(0, firstOther);
  const others = firstOther === -1 ? [] : parts.slice(firstOther);
  const spaced = others.length > 0 ? spacedPredicateParticle(others[0]) : null;
  if (spaced) particles.push(spaced);
  if (particles.length === 0) return null;
  if (!spaced && others.length > 0 && !others.some(isPredicatePart)) return null;

  // "에 + 은/는" → ["에은", "에는"]
  const surfaces = particles.reduce<string[]>(
    (acc, label) => acc.flatMap((s) => (particleSurfaces(label) ?? []).map((x) => s + x)),
    [""],
  );
  for (const surface of surfaces) {
    const head = w + surface;
    const rest = ans.slice(head.length);
    if (ans.startsWith(head) && /^\s+\S/.test(rest)) {
      return { head, rest: rest.trim(), particleHint: particles.join(" + ") };
    }
  }
  return null;
}

/**
 * 명사·부사 정답에 서술어가 섞였는지 본다.
 * - 부사: answer가 word 그대로가 아니면 문제.
 * - 명사: hint가 "조사 + -문형"이거나, hint는 조사뿐인데 answer 뒤에 말이 더 붙어 있으면 문제.
 */
export function structureIssue(
  item: Omit<BlankItem, "sentence">,
  pos?: PartOfSpeech,
): StructureIssue | null {
  const { word, answer, hint } = item;
  if (isAdverbItem(word, answer, pos)) {
    return answer.trim() === word.trim() ? null : "adverb-answer";
  }
  if (
    isNounItem(word, answer, pos) &&
    (isParticleGrammarMixed(hint) || splitNounAnswer(word, answer, hint))
  ) {
    return "noun-predicate";
  }
  return null;
}

// ── 빈칸 ──────────────────────────────────────────────────────────────

const ANY_BLANK = /[(（]\s*[)）]/g;

/** 빈칸 표기 "()"·"(  )"·"（ ）"를 "( )"로 통일한다(치환 코드가 "( )"를 전제로 한다). */
export function normalizeBlank(sentence: string): string {
  return sentence.replace(ANY_BLANK, "( )");
}

export function blankCount(sentence: string): number {
  return (sentence.match(ANY_BLANK) ?? []).length;
}

/**
 * 빈칸을 정확히 하나로 맞춘다. 빈칸이 하나면 표기만 통일하고, 하나도 없으면 sentence에 그대로
 * 적힌 answer를 "( )"로 바꾼다 — answer가 어절 경계(앞: 문장 시작·공백 / 뒤: 공백·문장부호·끝)에서
 * 정확히 한 번 나올 때만. 그 밖에는 어디를 비울지 알 수 없으므로 null.
 */
export function restoreBlank<T extends { sentence: string; answer: string }>(item: T): T | null {
  const sentence = normalizeBlank(item.sentence);
  const count = blankCount(sentence);
  if (count === 1) return sentence === item.sentence ? item : { ...item, sentence };
  const answer = item.answer.trim();
  if (count > 1 || !answer) return null;

  const hits: number[] = [];
  for (let at = sentence.indexOf(answer); at !== -1; at = sentence.indexOf(answer, at + 1)) {
    const before = sentence.slice(0, at);
    const after = sentence.slice(at + answer.length);
    if (/(^|\s)$/.test(before) && /^($|\s|[.,!?~…:;"'”’)])/.test(after)) hits.push(at);
  }
  if (hits.length !== 1) return null;
  return {
    ...item,
    sentence: `${sentence.slice(0, hits[0])}( )${sentence.slice(hits[0] + answer.length)}`,
  };
}

// ── 결정적 보정 ───────────────────────────────────────────────────────

/**
 * answer가 부사로 시작하지 않는 부사 문제("꾸준히 ( )" + "운동을 해야…")를 고친다.
 * 빈칸을 채운 완성 문장에 부사가 독립된 어절로 정확히 한 번 있으면 그 자리를 빈칸으로 다시 뚫는다.
 * 문장에 부사가 없거나 여러 번 나오면 어디를 뚫을지 알 수 없으므로 null.
 */
function reblankAdverb<T extends BlankItem>(item: T): T | null {
  const word = item.word.trim();
  const filled = item.sentence.replace(/\(\s*\)/, () => item.answer.trim());
  const tokens = filled.split(/(\s+)/);
  const bare = (t: string) => t.replace(/[.,!?~…]+$/, "");
  const hits = tokens.flatMap((t, i) => (bare(t) === word ? [i] : []));
  if (hits.length !== 1) return null;
  const at = hits[0];
  tokens[at] = `( )${tokens[at].slice(word.length)}`;
  return { ...item, answer: word, sentence: tokens.join(""), hint: "" };
}

/**
 * 재생성 후에도 서술어가 answer에 남은 명사·부사를 문자열 이동만으로 고친다.
 * answer의 나머지를 빈칸 바로 뒤로 옮길 뿐이라 완성 문장은 바뀌지 않는다.
 * 확실한 형태(명사: word+조사+공백+나머지 / 부사: word+공백+나머지 또는 문장 속 부사 하나,
 * 빈칸 하나)가 아니면 null.
 */
export function repairStructure<T extends BlankItem>(item: T, pos?: PartOfSpeech): T | null {
  const issue = structureIssue(item, pos);
  if (!issue || blankCount(item.sentence) !== 1) return null;

  const word = item.word.trim();
  const answer = item.answer.trim();
  let moved: { head: string; rest: string; hint: string };
  if (issue === "adverb-answer") {
    if (!answer.startsWith(`${word} `)) return reblankAdverb(item);
    moved = { head: word, rest: answer.slice(word.length).trim(), hint: "" };
  } else {
    const split = splitNounAnswer(word, answer, item.hint);
    if (!split) return null;
    moved = { head: split.head, rest: split.rest, hint: split.particleHint };
  }
  return {
    ...item,
    answer: moved.head,
    sentence: item.sentence.replace(/\(\s*\)/, () => `( ) ${moved.rest}`),
    hint: moved.hint,
  };
}

// ── 재생성 결과 채택 ──────────────────────────────────────────────────

/**
 * fixed.hint가 비었을 때 원본으로 되돌릴지. 부사는 빈 hint가 정답이므로 되돌리지 않는다.
 * 단 부사가 answer에 없으면(서술어가 정답) 힌트가 사라지면 풀 수 없으므로 비우지 않는다.
 */
export function resolveFixedHint(
  fixed: { word: string; answer: string; hint: string },
  originalHint: string,
  pos?: PartOfSpeech,
): string {
  if (isAdverbItem(fixed.word, fixed.answer, pos) && answerHasWord(fixed.word, fixed.answer)) return "";
  return fixed.hint || originalHint;
}

/**
 * 길이 검사의 허용 오차(어절). 프롬프트의 목표 범위는 그대로 두고 검사만 느슨하게 한다 —
 * 1어절 부족 때문에 멀쩡한 문장을 다시 만들다 뜻까지 바뀌는 손해가 더 컸다(run3: 60문제 중 38문제).
 */
export const LENGTH_TOLERANCE = 1;

/**
 * hint가 단독 종결어미(-았/었어요 등)뿐인 문제를 한 요청에서 이 개수까지는 다시 만들지 않고 둔다.
 * 선생님 지시(2026-12-01): 자연스러운 "얼굴이 부었어요"를 굳이 다른 문법으로 바꾸지 않는다.
 */
export const MAX_BARE_ENDINGS = 2;

/** 검사용 범위. 어떤 급수든 3어절 미만은 통과시키지 않는다(A1 4-6 → 3-7). */
export function tolerantRange([min, max]: [number, number]): [number, number] {
  return [Math.max(3, min - LENGTH_TOLERANCE), max + LENGTH_TOLERANCE];
}

/** 어절 수가 [min, max]를 벗어난 정도(범위 안이면 0). */
export function lengthDeviation(count: number, [min, max]: [number, number]): number {
  return count < min ? min - count : count > max ? count - max : 0;
}

export interface RepeatCandidate {
  hint: string;
  /** 부사처럼 빈 hint가 정당한 경우 true. */
  emptyHintOk: boolean;
  lengthDev: number;
  /** 빈칸이 정확히 하나인지. 아니면 다른 조건과 상관없이 채택하지 않는다. */
  blankOk: boolean;
  /** 구조·문법·형식 문제 개수(서술어 혼입, 단독 종결어미 등). */
  problems: number;
}

/**
 * 반복 교체 후보를 채택할지. 채택 시점의 hint 목록으로 다시 세므로,
 * 병렬로 나온 후보들이 같은 문법으로 몰려도 상한을 넘기는 것부터 탈락한다.
 * @returns 거절 이유. 채택이면 null.
 */
export function rejectRepeatReplacement(
  currentHints: string[],
  idx: number,
  cap: number,
  original: RepeatCandidate,
  candidate: RepeatCandidate,
): string | null {
  if (!candidate.blankOk) return "빈칸 없음";
  const counts = countHints(currentHints);
  const oldKey = hintKey(currentHints[idx]);
  const newKey = hintKey(candidate.hint);
  if ((counts.get(oldKey) ?? 0) <= cap) return "이미 상한 안으로 해소됨";
  if (!newKey && !candidate.emptyHintOk) return "hint가 빔";
  if (newKey === oldKey) return "같은 hint";
  if (newKey && (counts.get(newKey) ?? 0) + 1 > cap) return "새 hint도 상한 초과";
  if (candidate.lengthDev > original.lengthDev) return "길이 악화";
  if (candidate.problems > original.problems) return "구조 악화";
  return null;
}

// ── 길이만 고치기 ─────────────────────────────────────────────────────

const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const bareWord = (token: string | undefined) => (token ?? "").replace(/[.,!?~…]+$/, "");

/** 빈칸 바로 뒤 어절. 빈칸이 문장 끝이면 바로 앞 어절. 받침·뜻이 걸린 자리라 바뀌면 안 된다. */
function blankNeighbor(sentence: string): { side: "next" | "prev"; word: string } {
  const [before, after = ""] = sentence.split("( )");
  const next = bareWord(after.trim().split(/\s+/)[0]);
  if (next) return { side: "next", word: next };
  return { side: "prev", word: bareWord(before.trim().split(/\s+/).pop()) };
}

function exposesAnswer(sentence: string, answer: string): boolean {
  const a = answer.trim();
  const rest = sentence.replace("( )", " ");
  // 한 글자 정답("더")은 다른 낱말("덥더라도") 속에 흔히 들어 있으므로 어절 단위로만 본다.
  return a.length >= 2 ? rest.includes(a) : rest.split(/\s+/).some((t) => bareWord(t) === a);
}

/**
 * 길이만 고친 sentence/translation을 채택할지. answer·hint·meaning은 원본을 그대로 쓰므로 문장이
 * 같은 빈칸에 같은 정답을 받는지 확인한다. 하나라도 어긋나면 원본을 유지한다.
 * @param range 프롬프트가 제시한 목표 범위(허용 오차를 더하지 않은 것).
 * @returns 거절 이유. 채택이면 null.
 */
export function rejectLengthFix(
  original: { sentence: string; answer: string },
  fixed: { sentence: string; translation: string },
  range: [number, number],
): string | null {
  if (blankCount(fixed.sentence) !== 1 || !fixed.sentence.includes("( )")) return "빈칸이 하나가 아님";
  if (exposesAnswer(fixed.sentence, original.answer)) return "정답이 문장에 노출됨";
  const dev = (sentence: string) =>
    lengthDeviation(countWords(sentence.replace("( )", () => original.answer)), range);
  if (dev(fixed.sentence) >= dev(original.sentence)) return "길이가 나아지지 않음";
  if (
    (fixed.translation.match(/\[[^[\]]+\]/g) ?? []).length !== 1 ||
    (fixed.translation.match(/[[\]]/g) ?? []).length !== 2
  ) return "번역 대괄호가 한 쌍이 아님";
  const a = blankNeighbor(original.sentence);
  const b = blankNeighbor(fixed.sentence);
  if (a.side !== b.side || a.word !== b.word) return "빈칸 옆 어절이 바뀜";
  return null;
}

/**
 * 새로 만든 문제가 원본보다 나은지. 문제 개수가 줄거나(같으면 길이가 나아지고), 원본을 결정적으로
 * 보정한 것보다 나쁘지 않아야 한다.
 */
export function isBetterRegeneration(
  original: RepeatCandidate,
  repairedOriginal: RepeatCandidate,
  candidate: RepeatCandidate,
): boolean {
  if (!candidate.blankOk && original.blankOk) return false;
  if (candidate.blankOk && !original.blankOk) return true;
  if (candidate.problems > repairedOriginal.problems) return false;
  return candidate.problems < original.problems ||
    (candidate.problems === original.problems && candidate.lengthDev < original.lengthDev);
}
