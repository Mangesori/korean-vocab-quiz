// 명사 어휘의 "명사에 직접 붙는 문법" 프롬프트 예시(급수별).
// form은 _shared/grammar.ts GRAMMAR_ITEMS의 해당 급수 form과 글자까지 같아야 한다
// (quality-rules.test.ts가 검사한다) — 급수 밖 문법이 예시로 새지 않게 하기 위해서다.
import type { CefrLevel } from "../_shared/grammar.ts";

export interface NounGrammarExample {
  form: string;
  word: string;
  sentence: string;
  answer: string;
  hint: string;
}

export const NOUN_GRAMMAR_EXAMPLES: Record<CefrLevel, NounGrammarExample[]> = {
  A1: [
    { form: "만(한정)", word: "커피", sentence: "저는 아침에 ( ) 마셔요.", answer: "커피만", hint: "만" },
    { form: "한테&께(대상)", word: "동생", sentence: "어제 ( ) 선물을 줬어요.", answer: "동생한테", hint: "한테" },
    { form: "도(포함)", word: "빵", sentence: "배가 고파서 ( ) 먹었어요.", answer: "빵도", hint: "도" },
  ],
  A2: [
    { form: "N 때문에", word: "감기", sentence: "지난주에는 ( ) 학교에 못 갔어요.", answer: "감기 때문에", hint: "때문에" },
    { form: "N(이)라서", word: "방학", sentence: "지금은 ( ) 학교에 사람이 별로 없어요.", answer: "방학이라서", hint: "(이)라서" },
    { form: "밖에", word: "물", sentence: "냉장고에 ( ) 없어서 장을 보러 갔어요.", answer: "물밖에", hint: "밖에" },
    { form: "N인 것 같다", word: "배우", sentence: "저 사람은 유명한 ( ).", answer: "배우인 것 같아요", hint: "인 것 같다 + 아/어요" },
  ],
  B1: [
    { form: "을/를 위해(서)", word: "건강", sentence: "아버지는 ( ) 매일 아침 한 시간씩 공원을 걸으세요.", answer: "건강을 위해서", hint: "을/를 위해서" },
    { form: "(이)라도", word: "전화", sentence: "바빠서 못 오면 미리 ( ) 해 줬으면 좋겠어요.", answer: "전화라도", hint: "(이)라도" },
    { form: "인데도", word: "휴일", sentence: "어제는 ( ) 회사에 나가서 하루 종일 일했어요.", answer: "휴일인데도", hint: "인데도" },
  ],
  B2: [
    { form: "마저", word: "전기", sentence: "태풍 때문에 물도 안 나오는데 ( ) 끊겨서 무척 불편했어요.", answer: "전기마저", hint: "마저" },
    { form: "에 비해(서)", word: "가격", sentence: "이 식당은 ( ) 음식 양이 많아서 늘 손님이 많아요.", answer: "가격에 비해서", hint: "에 비해서" },
    { form: "은/는커녕", word: "휴가", sentence: "요즘 일이 너무 많아서 ( ) 주말에도 제대로 못 쉬어요.", answer: "휴가는커녕", hint: "은/는커녕" },
  ],
  C1: [
    { form: "조차", word: "상상", sentence: "그런 일이 실제로 벌어질 줄은 ( ) 하지 못했습니다.", answer: "상상조차", hint: "조차" },
    { form: "을/를 계기로", word: "사고", sentence: "이번 ( ) 현장의 안전 규정이 크게 강화되었습니다.", answer: "사고를 계기로", hint: "을/를 계기로" },
    { form: "을/를 막론하고", word: "나이", sentence: "이 책은 ( ) 많은 독자에게 꾸준히 사랑받고 있습니다.", answer: "나이를 막론하고", hint: "을/를 막론하고" },
  ],
  C2: [
    { form: "-(으)ㄹ지라도", word: "전문가", sentence: "아무리 ( ) 모든 문제를 혼자서 해결할 수는 없는 법입니다.", answer: "전문가일지라도", hint: "이다 + -(으)ㄹ지라도" },
    { form: "-(으)ㄴ/는 한", word: "회원", sentence: "이 동호회의 ( ) 누구나 시설을 자유롭게 이용할 수 있습니다.", answer: "회원인 한", hint: "이다 + -(으)ㄴ/는 한" },
  ],
};
