// 단어 모드 일괄 생성을 묶음으로 나눠 부르고 합친다. AI 호출은 주입받으므로 네트워크 없이 테스트한다.

/**
 * 이 개수 이상이면 두 묶음으로 나눈다. 15단어 한 번에 88~109초가 걸리고 130초 제한에 자주 닿아
 * 생성 전체가 실패했다(2026-12-01 비교). 7단어 이하는 한 번에 불러도 제한에 여유가 있고,
 * 나누면 묶음이 너무 작아져 문법 분산만 나빠진다.
 */
export const SPLIT_MIN_WORDS = 8;
/** 빠진 단어를 하나씩 채울 때의 동시 호출 수. */
export const FILL_CONCURRENCY = 5;

/** 입력 순서를 유지한 묶음들. 단어가 없으면 빈 배열. */
export function splitWords(words: string[]): string[][] {
  if (words.length === 0) return [];
  if (words.length < SPLIT_MIN_WORDS) return [words];
  const half = Math.ceil(words.length / 2);
  return [words.slice(0, half), words.slice(half)];
}

const compact = (s: string) => s.normalize("NFC").replace(/[\s.,!?~·"'()[\]-]/g, "");
const same = (a: string, b: string) => a.trim() === b.trim();
const loose = (a: string, b: string) => compact(a) === compact(b);
/** 한쪽이 다른 쪽을 포함("한 통"/"편지 한 통"). 한 글자는 우연히 포함되기 쉬워 제외한다. */
const contains = (a: string, b: string) => {
  const [x, y] = [compact(a), compact(b)];
  return Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x));
};

/**
 * 한 묶음의 응답을 그 묶음의 단어 자리에 하나씩 놓는다. 없는 자리는 null.
 * 똑같은 것 → 공백·부호만 다른 것 → 다른 묶음의 단어(잘못 만들어 온 것)는 버림 → 포함 관계 →
 * 남은 것은 빈 자리에 순서대로(모델이 word를 다르게 적은 경우, 기존 동작).
 */
export function matchProblems<T extends { word: string }>(
  words: string[],
  problems: T[],
  otherWords: string[] = [],
): (T | null)[] {
  const slots: (T | null)[] = words.map(() => null);
  let rest = [...problems];
  const place = (matches: (a: string, b: string) => boolean) => {
    words.forEach((word, i) => {
      if (slots[i]) return;
      const at = rest.findIndex((p) => matches(word, p.word));
      if (at !== -1) slots[i] = rest.splice(at, 1)[0];
    });
  };
  place(same);
  place(loose);
  rest = rest.filter((p) => {
    // 같은 단어가 이 묶음에도 있으면 남은 것은 여분이므로 역시 버린다.
    const foreign = [...otherWords, ...words].some((w) => loose(w, p.word));
    if (foreign) console.warn(`[batch] 묶음 밖이거나 남는 단어 "${p.word}" 문제를 버림`);
    return !foreign;
  });
  place(contains);
  place(() => true);
  return slots;
}

export interface BatchDeps<T> {
  /** 묶음 하나를 만든다. 쓸 수 있는 문제가 하나도 없으면 던진다. */
  callBatch(words: string[], otherWords: string[], index: number): Promise<T[]>;
  /** 빠진 단어 하나를 만든다. 시간이 없거나 결과가 못 쓸 것이면 null. */
  fillWord(word: string, made: T[]): Promise<T | null>;
  /** 다시 불러도 소용없는 오류(잔액 부족 등 429가 아닌 4xx). */
  isFatal(error: unknown): boolean;
  isRateLimit(error: unknown): boolean;
}

export interface BatchResult<T> {
  /** 입력 순서의 문제들(만들지 못한 단어는 빠져 있다). */
  problems: T[];
  missing: string[];
  /** 다시 불러도 소용없는 오류가 있었다 — 뒤의 AI 호출(품질 검사)도 건너뛰어야 한다. */
  fatal: boolean;
}

/**
 * 묶음을 병렬로 만들고 합친다.
 * - 모두 실패하면 던진다(429 > 다시 불러도 소용없는 4xx > 그 밖의 오류 순으로 고른다).
 * - 일부만 실패하거나 문제가 빠졌으면 그 단어들을 하나씩 채운다. 그래도 안 되면 제외한다.
 */
export async function generateInBatches<T extends { word: string }>(
  words: string[],
  deps: BatchDeps<T>,
): Promise<BatchResult<T>> {
  const chunks = splitWords(words);
  if (chunks.length === 0) throw new Error("생성된 문제가 없습니다");

  const settled = await Promise.allSettled(
    chunks.map((chunk, i) => deps.callBatch(chunk, chunks.filter((_, j) => j !== i).flat(), i)),
  );
  const errors = settled.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  if (errors.length === chunks.length) {
    throw errors.find(deps.isRateLimit) ?? errors.find(deps.isFatal) ?? errors[0];
  }
  settled.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(`[batch] 묶음 ${i + 1}/${chunks.length} 실패(${chunks[i].length}단어):`, r.reason);
    }
  });

  const slots = chunks.flatMap((chunk, i) => {
    const r = settled[i];
    if (r.status === "rejected") return chunk.map(() => null);
    return matchProblems(chunk, r.value, chunks.filter((_, j) => j !== i).flat());
  });

  let fatal = errors.some(deps.isFatal);
  // 호출 한도(429)나 소용없는 4xx를 만나면 남은 단어는 부르지 않는다.
  let stop = fatal;
  const queue = slots.flatMap((p, i) => (p ? [] : [i]));
  if (queue.length > 0 && !stop) {
    console.warn(`[batch] 빠진 단어 ${queue.length}개를 하나씩 채움: ${queue.map((i) => words[i]).join(", ")}`);
  }
  const worker = async () => {
    while (!stop && queue.length > 0) {
      const i = queue.shift()!;
      try {
        const made = await deps.fillWord(words[i], slots.filter((p): p is T => p !== null));
        if (made) slots[i] = { ...made, word: words[i] };
      } catch (error) {
        console.error(`[batch] "${words[i]}" 채우기 실패:`, error);
        if (deps.isFatal(error)) fatal = true;
        if (deps.isFatal(error) || deps.isRateLimit(error)) stop = true;
      }
    }
  };
  if (!stop) await Promise.all(Array.from({ length: Math.min(FILL_CONCURRENCY, queue.length) }, worker));

  const missing = words.filter((_, i) => !slots[i]);
  if (missing.length > 0) console.error(`[batch] 만들지 못해 제외한 단어 ${missing.length}개: ${missing.join(", ")}`);
  return { problems: slots.filter((p): p is T => p !== null), missing, fatal };
}
