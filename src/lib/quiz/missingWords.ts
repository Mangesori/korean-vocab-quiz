/**
 * 입력한 단어 중 문제가 만들어지지 않은 단어를 찾는다.
 *
 * AI가 word를 입력과 조금 다르게 적을 수 있어서(띄어쓰기, 괄호 설명 등) 세 단계로 짝을 짓는다:
 * 똑같은 것 → 공백·부호를 뺀 것이 같은 것 → 한쪽이 다른 쪽을 포함하는 것. 같은 단어를 두 번
 * 입력했으면 문제도 두 개여야 하므로 하나씩 소진하며 센다.
 *
 * 그래도 짝을 못 찾은 문제가 남으면 그 문제가 어느 단어의 것인지 알 수 없다. 이때는 빠진 개수만
 * 확실하므로 names를 비워서 준다(멀쩡한 단어를 빠졌다고 알리지 않기 위해서).
 */
export function findMissingWords(
  inputWords: string[],
  problemWords: string[],
): { count: number; names: string[] } {
  const compact = (s: string) => s.normalize("NFC").replace(/[\s.,!?~·"'()[\]-]/g, "");
  const matchers: ((input: string, made: string) => boolean)[] = [
    (a, b) => a.trim() === b.trim(),
    (a, b) => compact(a) === compact(b),
    (a, b) => {
      const [x, y] = [compact(a), compact(b)];
      // 한 글자("더" ⊂ "더하다")는 우연히 포함되기 쉬워 제외한다.
      return Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x));
    },
  ];

  let missing = [...inputWords];
  const made = problemWords.filter((w) => w?.trim());
  for (const matches of matchers) {
    missing = missing.filter((input) => {
      const at = made.findIndex((m) => matches(input, m));
      if (at === -1) return true;
      made.splice(at, 1);
      return false;
    });
  }

  const count = Math.max(0, missing.length - made.length);
  return { count, names: made.length === 0 ? missing : [] };
}

const MAX_NAMES = 5;

/** 선생님에게 보여 줄 안내 문구. 빠진 단어가 없으면 null. */
export function missingWordsMessage(inputWords: string[], problemWords: string[]): string | null {
  const { count, names } = findMissingWords(inputWords, problemWords);
  if (count === 0) return null;
  if (names.length === 0) {
    return `입력하신 단어 중 ${count}개는 예문을 만들지 못했어요. 미리보기에서 확인해 주세요.`;
  }
  const rest = names.length - MAX_NAMES;
  const list = names.slice(0, MAX_NAMES).join(", ") + (rest > 0 ? ` 외 ${rest}개` : "");
  return `예문을 만들지 못한 단어가 있어요: ${list}`;
}
