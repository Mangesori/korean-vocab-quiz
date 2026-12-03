/**
 * 문장에서 정답이 놓인 위치를 찾는다.
 *
 * 단순 indexOf는 짧은 정답("더", "잘")이 앞 단어 속에 먼저 나오면 엉뚱한 곳을 가리킨다.
 * (예: "날씨가 덥더라도 더 열심히 해요"에서 "더"는 "덥더라도"의 두 번째 글자가 먼저 잡힌다.)
 * 그래서 어절(공백으로 나뉜 단위)의 시작에서 일치하는 곳을 먼저 찾고,
 * 없으면 기존처럼 첫 indexOf로 되돌린다. 못 찾으면 -1.
 */
export function findAnswerIndex(sentence: string, answer: string): number {
  if (!answer) return -1;
  for (let at = sentence.indexOf(answer); at !== -1; at = sentence.indexOf(answer, at + 1)) {
    if (at === 0 || /\s/.test(sentence[at - 1])) return at;
  }
  return sentence.indexOf(answer);
}
