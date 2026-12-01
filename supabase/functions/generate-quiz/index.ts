import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { renderGuide, LEVEL_SENTENCE_LENGTH, sentenceLengthRange, type CefrLevel } from "../_shared/grammar.ts";
import { A1_VOCAB } from "../_shared/vocab-a1.ts";
import {
  normalizeHint,
  normalizeProblemHints,
  parsePartOfSpeech,
  PARTS_OF_SPEECH,
  type PartOfSpeech,
} from "./hint-normalize.ts";
import {
  blankCount,
  countHints,
  findRepeatExcess,
  hintKey,
  isAdverbItem,
  isBetterRegeneration,
  lengthDeviation,
  MAX_BARE_ENDINGS,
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
import { generateInBatches, matchProblems, splitWords } from "./batch.ts";
import { NOUN_GRAMMAR_EXAMPLES } from "./noun-grammar.ts";
import {
  callClaude,
  type CallClaudeOptions,
  ClaudeApiError,
  type ClaudeCallResult,
  stripMarkdownJsonFence,
  type ClaudeJsonSchemaFormat,
} from "../_shared/claude.ts";

// 빈칸 채우기 출력 스키마(§ 출력 형식 JSON 블록과 한 글자도 다르면 안 된다).
// includeShort일 때만 short_sentence/short_translation을 필드에 추가하고 필수로 둔다
// (§6-3이 "필수"라고 명시하므로 구조화된 출력에서도 그대로 강제한다).
function generateQuizOutputSchema(includeShort: boolean): ClaudeJsonSchemaFormat {
  const shortProperties = includeShort
    ? {
        short_sentence: { type: "string" },
        short_translation: { type: "string" },
      }
    : {};
  const required = [
    "word",
    "part_of_speech",
    "answer",
    "sentence",
    "hint",
    "translation",
    "meaning",
    ...(includeShort ? ["short_sentence", "short_translation"] : []),
  ];
  return {
    type: "json_schema",
    schema: {
      type: "object",
      properties: {
        problems: {
          type: "array",
          items: {
            type: "object",
            properties: {
              word: { type: "string" },
              // 서버 내부 검사용(부사·명사 구조 검사). 응답을 만들 때 옮기지 않으므로
              // 클라이언트와 저장 데이터에는 나가지 않는다.
              part_of_speech: { type: "string", enum: [...PARTS_OF_SPEECH] },
              answer: { type: "string" },
              sentence: { type: "string" },
              hint: { type: "string" },
              translation: { type: "string" },
              meaning: { type: "string" },
              ...shortProperties,
            },
            required,
            additionalProperties: false,
          },
        },
      },
      required: ["problems"],
      additionalProperties: false,
    },
  };
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

console.log("Loading generate-quiz function...");

// 아래 두 문구는 quizzes 트리거(enforce_quiz_quota)가 던지는 문장과 글자까지 같아야 한다.
// 사전 체크(이 함수)와 저장 시 트리거는 같은 상황에서 같은 말을 해야 하기 때문이다.
// 트리거 쪽 문장을 고치면 여기도 같이 고칠 것 —
// supabase/migrations/20260716000000_add_plan_limits_and_quota_trigger.sql
const QUOTA_UNKNOWN_MESSAGE =
  "퀴즈 생성 한도를 확인할 수 없어서 퀴즈를 만들지 못했어요. 잠시 후 다시 시도해 주세요.";

function quotaExceededMessage(quizLimit: number, period: string | null): string {
  // 트리거의 CASE _period WHEN 'week' THEN '이번 주' ELSE '이번 달' END 와 같은 규칙.
  const periodLabel = period === "week" ? "이번 주" : "이번 달";
  // 업그레이드 안내는 일부러 없다 — 지금은 결제 연동도 요금제 페이지도 없어서(체험 기간 파킹)
  // 올릴 방법 자체가 없기 때문. 구독제 시작 시 트리거와 함께 문구를 고칠 것.
  return `${periodLabel} 퀴즈 생성 한도(${quizLimit}개)를 다 썼어요`;
}

// quiz_quota_status RPC의 반환 형태.
interface QuotaStatus {
  plan: string | null;
  quiz_limit: number | null;
  period: string | null;
  used: number | null;
  allowed: boolean;
}

interface QuizRequest {
  // "words"(기본) = 단어 배열을 받아 AI가 문장을 짓는 기존 방식.
  // "prompt" = 선생님이 쓴 자유 텍스트(기사 원문 + 단어 목록 + 요청사항)를 통째로 AI에 넘긴다.
  //            코드는 그 텍스트를 파싱하지 않는다. mode가 없으면 "words"로 본다(하위 호환).
  mode?: "words" | "prompt";
  // mode === "prompt"일 때만 사용. 선생님이 작성한 글 전체.
  promptText?: string;
  // mode === "prompt"일 때만 사용. null이면 AI가 자료를 보고 개수를 정한다.
  problemCount?: number | null;
  // mode === "prompt"에서는 안 온다.
  words?: string[];
  difficulty: string;
  translationLanguage: string;
  wordsPerSet: number;
  regenerateSingle?: boolean;
  // 'create' = 새 퀴즈를 만드는 호출(한도 사전 체크 대상).
  // 'regenerate' = 이미 저장된 퀴즈의 문제만 다시 만드는 호출(INSERT가 없어 한도와 무관).
  // 안 보내면 'create'로 본다 — 아래 사전 체크 주석 참고.
  purpose?: "create" | "regenerate";
  sentenceMakingEnabled?: boolean;
  recordingEnabled?: boolean;
  recordingMode?: "read" | "listen" | "mixed";
  recordingModes?: Array<{ wordIndex: number; mode: "read" | "listen" }>;
  skipFillBlank?: boolean;
  matchupEnabled?: boolean;
  typeAnswerEnabled?: boolean;
  wordMagnetEnabled?: boolean;
}

interface Problem {
  id: string;
  word: string;
  answer: string;
  sentence: string;
  hint: string;
  translation: string;
  meaning?: string; // 단어(기본형)의 짧은 뜻 — 매치업/문장만들기 뜻 칸에 사용
  // B1+ 말하기 연습/문장 순서 맞추기용 짧은(≤25자) 완성형 문장 + 번역
  short_sentence?: string;
  short_translation?: string;
}

/** 모델이 준 그대로의 문제. part_of_speech는 서버 안에서만 쓰고 Problem으로 옮기지 않는다. */
type RawProblem = Problem & { part_of_speech?: unknown };

interface MatchupProblem {
  problem_id: string;
  korean_text: string;
  meaning_text: string;
}

interface TypeAnswerProblem {
  problem_id: string;
  prompt: string; // 뜻
  answer: string; // 한국어 단어(기본형)
}

interface SentenceMakingProblem {
  problem_id: string;
  word: string;
  word_meaning: string;
  model_answer: string;
}

interface RecordingProblem {
  problem_id: string;
  sentence: string;
  mode: "read" | "listen";
  translation: string;
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: "영어",
  zh_CN: "중국어 간체",
  zh_TW: "중국어 번체",
  ja: "일본어",
  vi: "베트남어",
  th: "태국어",
  id: "인도네시아어",
  es: "스페인어",
  fr: "프랑스어",
  de: "독일어",
  ru: "러시아어",
};

const CEFR_LEVELS: CefrLevel[] = ["A1", "A2", "B1", "B2", "C1", "C2"];

// DIFFICULTY_GUIDES는 supabase/functions/_shared/grammar.ts의 GRAMMAR_ITEMS로부터
// renderGuide()가 만든다 — 문장 은행 태그와 이 프롬프트가 같은 기준을 쓰게 하기 위해서다.
// (렌더 결과가 예전 리터럴과 한 글자도 다르지 않음을 scratchpad/extract-grammar.mjs로 검증했다.)
function difficultyGuide(level: string): string {
  return renderGuide(CEFR_LEVELS.includes(level as CefrLevel) ? (level as CefrLevel) : "A1");
}

// short_sentence(B1+ 문장 순서 맞추기·말하기 연습용) 길이 규격. 세 프롬프트 빌더와
// selfCheckSection이 전부 이 함수를 쓴다 — 예전에 손으로 3곳에 따로 적어뒀다가
// 한 곳만 못 고쳐서 옛 규격("20~30자")이 남았던 사고(c1bfd88)가 있었다.
function shortSentenceLen(difficulty: string): string {
  return difficulty === "B1"
    ? "6-8어절(띄어쓰기로 나눈 덩어리 수)"
    : "7-9어절(띄어쓰기로 나눈 덩어리 수)";
}

/**
 * §8 자기 점검 블록. generateDetailedPrompt·generatePromptModePrompt가 공유한다(문구 동일).
 * 항목 번호와 "N 가지" 개수는 배열에서 자동으로 매긴다(손으로 맞추다 어긋나지 않게).
 *
 * "hint가 단순 종결어미뿐인가"는 A1을 제외한다 — A1은 §3 라벨에 "반드시 포함"이 없어 문법이
 * 필수가 아니므로, 이 체크를 A1에도 적용하면 없는 규칙을 검증하라는 모순이 된다.
 * (실측 2026-08-21: B1 15문제 중 5개가 hint "-았/었어요" 단독으로만 나와서 추가했다.)
 *
 * "같은 hint"와 "명사·부사 answer" 점검은 선생님 피드백(15문제에 "이/가" 4번, 부사·명사
 * answer에 서술어가 섞임)으로 추가했다. 코드 쪽 검사는 quality-rules.ts에 있다.
 *
 * short_sentence 길이는 includeShort일 때만 넣는다 — §2 후보 평가는 빈칸 채우기 sentence
 * 얘기라 short_sentence(§6-3, 별도 규격)는 거기 안 걸린다. 실측(2026-08-21): 자기점검이
 * 없을 때 short_sentence 어절 평균이 4.51(지시 6-8)이었다.
 */
function selfCheckSection(
  difficulty: string,
  includeShort = false,
  problemCount: number | null = null,
  split?: SplitInfo,
): string {
  const items = [
    `**모든 sentence에 "( )"가 정확히 한 번 있는가** — 정답을 채운 완성 문장이면 answer 자리를 "( )"로 되돌리세요.`,
    `**목록 밖 문법 금지** — 사용한 문법이 위 ${difficulty} 목록에 실제로 있는지 확인하세요.
   목록에 없으면 학생이 아직 배우지 않은 문법이므로 쓰지 말고, 목록 안의 다른 문법으로 바꾸세요.
   대상 단어를 제외한 나머지 어휘도 ${difficulty} 수준을 넘지 않아야 합니다.`,
    `**( ) 뒤에 보조용언이 남지 않았는가** — "( ) 해요", "( ) 싶어요", "( ) 있어요"는 전부 틀렸습니다.
   그 보조용언까지 answer에 넣고 sentence에서는 빼세요.`,
    `**hint에 종결 어미를 붙였는가** — answer가 "-아/어요"나 "-습니다"로 끝나면
   hint도 "기본 문법 + 아/어요" 형태여야 합니다.`,
    `**sentence가 §3의 "길이:" 범위 안인가** — "( )"에 answer를 넣어 읽었을 때의 어절 수를
   세어(출력에는 "( )" 유지) 범위를 벗어났으면, 부족하면 상황·이유·부가설명을 자연스럽게 덧붙이고 초과하면
   군더더기를 정리해 조정하세요. 단, 이 점검은 §1·§7보다 낮은 우선순위입니다 — 억지로
   끼워 맞춰 부자연스러워질 바엔 범위를 살짝 벗어나는 쪽을 택하세요.`,
    `**명사·부사 answer에 서술어가 섞이지 않았는가** — §4대로 서술어를 ( ) 뒤로 옮기세요.`,
    `**같은 hint가 조사까지 세어 ${hintCapText(difficulty, problemCount, split)}을 넘지 않는가** — 넘으면 §2 Step 3대로 바꾸세요(§1보다 낮은 우선순위).`,
  ];
  if (difficulty !== "A1") {
    items.push(`**hint가 단순 종결어미뿐인가** — hint가 "-아/어요", "-았/었어요", "-습니다" 같은 기본
   종결형 하나뿐이면, 위 §3 목록에서 자연스럽게 결합할 수 있는 ${difficulty} 문법이 있는지
   다시 확인해 추가하세요. 단, 억지로 끼워 넣어 부자연스러워질 바엔 종결어미만 쓰는 쪽을
   택하세요(이 점검도 §1보다 낮은 우선순위입니다).`);
  }
  if (includeShort) {
    items.push(`**short_sentence 길이를 지켰는가** — short_sentence의 어절 수를 세어 §6-3에 명시된
   ${shortSentenceLen(difficulty)} 범위인지 확인하세요. 이 점검도 §1보다 낮은
   우선순위입니다 — 억지로 늘리거나 줄여 부자연스러워질 바엔 범위를 살짝 벗어나는
   쪽을 택하세요.`);
  }
  const count = ["", "한", "두", "세", "네", "다섯", "여섯", "일곱", "여덟", "아홉"][items.length];

  return `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§8. 자연스러움 최종 점검
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· 완성된 각 문장을 읽고 "한국인 친구에게 이 문장을 보여줘도 어색하지 않은가?"를 점검하세요.
· 문장 끝에 마침표(.) 또는 물음표(?)를 반드시 붙이세요.

각 문제를 출력하기 전에 아래 ${count} 가지를 스스로 확인하세요.
${items.map((item, i) => `${"①②③④⑤⑥⑦⑧⑨"[i]} ${item}`).join("\n")}
· ${difficulty} 어휘 수준을 준수하되, 문맥상 자연스러운 표현을 우선하세요.`;
}

// 문법 카테고리 줄을 랜덤 셔플하여 AI의 나열 순서 편향을 제거
function shuffleGrammarGuide(guide: string): string {
  const lines = guide.split('\n');
  const grammarLines: string[] = [];
  const otherLines: { index: number; line: string }[] = [];

  // 문법 카테고리 줄과 나머지 줄 분리
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (
      trimmed.startsWith('- ') &&
      !trimmed.startsWith('- 길이:') &&
      !trimmed.startsWith('- 어휘:') &&
      !trimmed.startsWith('- 사용 가능:') &&
      !trimmed.startsWith('- 문법:')
    ) {
      grammarLines.push(line);
    } else {
      otherLines.push({ index: i, line });
    }
  });

  // Fisher-Yates 셔플
  for (let i = grammarLines.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [grammarLines[i], grammarLines[j]] = [grammarLines[j], grammarLines[i]];
  }

  // 재조합: 나머지 줄은 원래 위치에, 문법 줄은 셔플된 순서로 삽입
  const result: string[] = new Array(lines.length);
  otherLines.forEach(({ index, line }) => { result[index] = line; });
  let gi = 0;
  for (let i = 0; i < result.length; i++) {
    if (result[i] === undefined) {
      result[i] = grammarLines[gi++];
    }
  }

  return result.join('\n');
}

/**
 * A1 어휘 목록 주입 블록.
 *
 * 왜 필요한가: 지시문만으로는 어휘가 통제되지 않는다는 게 실사용에서 확인됐다
 * (A1 문제에 `실력`·`늘리다`·`꾸준히` — 전부 3급/B1 — 이 나왔다). §8의
 * "A1 어휘 수준을 준수하되" 한 줄로는 부족하다. 목록을 실제로 보여줘야 한다.
 *
 * **A1에만 넣는다.** 다른 등급은 목록 없이 기존 지시문만 쓴다.
 *
 * 배치는 §3(문법 가이드) 바로 뒤다. 문법 목록 옆에 어휘 목록이 오는 게 읽는 순서로
 * 자연스럽고, 무엇보다 **§8 자기 점검이 프롬프트 맨 끝에 남아야** 하기 때문이다
 * (마지막 지시가 검증이 되게 한다). 3천 자짜리 목록을 뒤쪽에 넣으면 §4·§5 규칙과
 * §8이 밀린다.
 *
 * @param subjectNoun 예외로 두는 "선생님이 준 단어"를 뭐라고 부를지. 단어 모드와
 *   프롬프트 모드에서 입력 형태가 달라 문구를 갈라 쓴다.
 */
/**
 * §1-2. 등급별 자연스러운 문장 예시 블록.
 *
 * 왜 필요한가: §7 블랙리스트(나쁜 예)는 있는데 좋은 예가 하나도 없었다. 금지 지시보다
 * 긍정 예시에 더 잘 반응하는 경향이 있어서, 각 등급의 실제 자연스러운 문장을 보여준다.
 *
 * 여기 쓰인 문법 표현은 전부 _shared/grammar.ts의 GRAMMAR_ITEMS에 실제로 있는 form이다
 * (지어낸 문법을 프롬프트에 넣었다가 발각된 전례가 있어, 반드시 실제 데이터에서 확인 후 사용).
 * generateDetailedPrompt·generatePromptModePrompt가 공유한다(문구 동일).
 */
function goodExampleSection(difficulty: string): string {
  const examples: Record<CefrLevel, string[]> = {
    A1: [
      '"배가 고파서 라면을 끓였어요." (문법: -아서/어서, -았/었어요)',
      '"주말에 친구를 만나고 싶어요." (문법: -고 싶다)',
    ],
    A2: [
      '"길이 막혀서 회의에 늦을 것 같아요." (문법: -(으)ㄹ 것 같다)',
      '"다이어트를 하기 때문에 저녁을 조금만 먹어요." (문법: -기 때문에)',
    ],
    B1: [
      '"요즘 바빠서 운동을 못 했더니 살이 좀 찐 것 같아요." (문법: -았/었더니, -(으)ㄴ 것 같다)',
      '"선생님이 숙제를 다시 해 오라고 하셔서 밤새 고생했어요." (문법: -(으)라고 하다)',
    ],
    B2: [
      '"갑자기 소나기가 오는 바람에 우산도 없이 다 젖어서 감기에 걸리고 말았어요." (문법: -는 바람에)',
      '"예전보다 요즘 물가가 오르는 탓에 장을 볼 때마다 부담을 느껴요." (문법: -는 탓에)',
    ],
    C1: [
      '"면접장에서 너무 긴장한 나머지 미리 준비했던 말을 다 잊어버리고 한참 동안 횡설수설하고 말았어요." (문법: -(으)ㄴ 나머지)',
      '"다들 아시다시피 이 동네는 옛날부터 교통이 불편하기로 유명했어요." (문법: -다시피)',
    ],
    C2: [
      '"아무리 앞날이 불확실할지라도 자신이 선택한 길이니 끝까지 최선을 다하겠다고 다짐했어요." (문법: -(으)ㄹ지라도)',
      '"규칙만 지키는 한 이 동아리는 누구나 자유롭게 가입할 수 있어요." (문법: -(으)ㄴ/는 한)',
    ],
  };
  const list = examples[CEFR_LEVELS.includes(difficulty as CefrLevel) ? (difficulty as CefrLevel) : "A1"];
  return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§1-2. ${difficulty} 수준 자연스러운 문장 예시
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
아래는 ${difficulty} 수준에서 실제로 자연스러운 문장의 예입니다. §2에서 후보 문장을 만들고 평가할 때
이 예시들의 자연스러움을 기준으로 삼으세요(단어·상황을 그대로 베끼라는 뜻은 아닙니다).
${list.map((e) => `· ${e}`).join('\n')}
`;
}

function a1VocabSection(difficulty: string, subjectNoun: string): string {
  if (difficulty !== "A1") return "";
  return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§3-2. A1 어휘 목록 — 이 안에서만 쓰세요
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
▶ A1 어휘 목록 — ${subjectNoun} 외에는 이 목록 안에서만 쓰세요
${A1_VOCAB.join(", ")}

· 위 목록에 없는 내용어(명사·동사·형용사·부사)를 쓰지 마세요.
· 조사·어미·의존명사·고유명사(이름·지명)는 목록에 없어도 됩니다.
· 목록 안에서 자연스러운 문장이 안 나오면 단어를 바꾸지 말고 문장 구조를 바꾸세요.
· 단, ${subjectNoun}는 이 제한의 예외입니다 — 목록에 없어도 그대로 쓰세요.
  선생님이 A1을 고르고도 더 높은 등급의 단어를 넣었다면 그건 의도한 것입니다.
`;
}

/** 알 수 없는 급수는 다른 코드와 마찬가지로 A1로 본다. */
function toCefrLevel(difficulty: string): CefrLevel {
  return CEFR_LEVELS.includes(difficulty as CefrLevel) ? (difficulty as CefrLevel) : "A1";
}

/** 명사에 직접 붙는 문법 예시(answer와 hint만). 해당 급수의 문법만 보여준다(noun-grammar.ts). */
function nounGrammarShort(difficulty: string): string {
  return NOUN_GRAMMAR_EXAMPLES[toCefrLevel(difficulty)]
    .map((e) => `"${e.answer}"→hint "${e.hint}"`)
    .join(", ");
}

/** 명사 answer에 서술어를 넣지 말라는 ✗/✓ 예시. "-(으)ㄹ까 봐"는 B1 문법이라 B1에만 보여준다. */
function nounPredicateExample(difficulty: string): string {
  return difficulty === "B1"
    ? `    ✗ answer "엄지발가락을 다칠까 봐"  ✓ sentence "문에 ( ) 다칠까 봐 조심했어요.", answer "엄지발가락을", hint "을/를"`
    : `    ✗ answer "커피를 마시고 싶어요"  ✓ sentence "따뜻한 ( ) 마시고 싶어요.", answer "커피를", hint "을/를"`;
}

/** 명사+인(관형형) hint 표기. A1 목록에는 "명사+인"이 없어 A1에는 넣지 않는다. */
function nounAdnominalRule(difficulty: string): string {
  return difficulty === "A1"
    ? ""
    : `
· 명사+인(관형형): "불규칙적인" → "이다 + -(으)ㄴ"`;
}

/** 빈칸 규칙. 상세·프롬프트 모드(§4 맨 앞)와 단순 프롬프트가 같은 문구를 쓴다. */
function blankRule(): string {
  return `▶ 빈칸: sentence에는 "( )"가 정확히 한 번 있어야 합니다. answer를 sentence에 그대로 쓰지 말고 그 자리를 "( )"로 비우세요.
    ✗ "저는 아침에 커피만 마셔요."  ✓ "저는 아침에 ( ) 마셔요."
`;
}

/** 퀴즈를 두 묶음으로 나눠 부를 때, 한 묶음 프롬프트가 알아야 할 나머지. */
interface SplitInfo {
  total: number;
  otherWords: string[];
}

/**
 * 같은 hint 상한 문구. 숫자는 코드 검사와 같은 함수(repeatHintCap)에서 얻는다.
 * 묶음이면 전체 상한의 절반을 목표로 하되 한 번 더 여유를 준다 — 전체 2번을 묶음당 딱 1번으로
 * 못박으면 명사가 많은 묶음에서 조사를 억지로 바꾸게 된다. 최종 판정은 합친 뒤 2차 검사가 한다.
 */
function hintCapText(difficulty: string, problemCount: number | null, split?: SplitInfo): string {
  if (split) {
    const half = Math.max(1, Math.floor(repeatHintCap(difficulty, split.total) / 2));
    return `되도록 ${half}번, 많아도 ${half + 1}번`;
  }
  return problemCount === null
    ? `문제 15개 기준 최대 ${repeatHintCap(difficulty, 15)}번(문제가 더 많으면 그 비율만큼)`
    : `최대 ${repeatHintCap(difficulty, problemCount)}번`;
}

/** §2 Step 3에 넣는 같은 hint 상한 규칙. generateDetailedPrompt·generatePromptModePrompt 공유. */
function hintCapRule(difficulty: string, problemCount: number | null, split?: SplitInfo): string {
  return `  · 같은 hint 상한: 조사(이/가, 을/를 등)도 세어 같은 hint는 ${hintCapText(difficulty, problemCount, split)}까지만 쓰세요.
    넘으면 다른 조사, §4의 명사에 직접 붙는 문법, §3의 다른 문법으로 바꾸세요. 단, 어색해지면 그대로 두세요(§1 우선).`;
}

/**
 * §4·§5·§6. generateDetailedPrompt와 generatePromptModePrompt가 공유한다. 다운스트림 파생
 * 로직(매치업·답 입력·문장 만들기, QuizPreview의 녹음 문장 생성)이 이 규칙들의 결과 형태를
 * 전제로 하므로 두 프롬프트가 반드시 같은 문구를 써야 한다.
 */
function blankRulesSection(difficulty: string, languageName: string): string {
  return `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§4. 빈칸·정답 작성 규칙
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

${blankRule()}
▶ 품사(part_of_speech): noun(단위명사·"○○적" 포함), verb, adjective, adverb, idiom(관용구), other 중 하나.

▶ 명사 어휘:
  · answer = "명사 + 조사" 또는 "명사 + 명사에 직접 붙는 문법". 서술어 동사·형용사는 sentence의 ( ) 뒤에 남깁니다.
    (명사에 "이다" 계열 문법을 붙여 끝낼 때만 ( )가 문장 끝에 올 수 있습니다.)
${nounPredicateExample(difficulty)}
  · 조사를 sentence에 쓰지 마세요 — 조사는 answer에 포함됩니다.
  · 주어 자리("이/가")에 몰지 말고 장소·시간·수단·대상·이유 등 여러 자리에서, 조사와 §3 ${difficulty} 목록의
    명사에 직접 붙는 문법(목록 밖은 금지)을 고루 쓰세요. 예: ${nounGrammarShort(difficulty)}
  · 예: word "미술관" → sentence "내일 친구하고 ( ) 가요.", answer "미술관에", hint "에"
  · word가 "숫자 + 단위명사"(예: "한 통", "두 명", "세 개") 형태면 숫자는 word 자체에 포함돼
    있어도 sentence에 남기고, ( )와 answer에는 단위명사+조사만 넣으세요 — 숫자는 셀 때마다
    바뀌는 수량 표현이지 그 단어의 일부가 아닙니다. hint에는 "[단위 명사]+조사" 식으로 표기해
    단위명사 어휘라는 걸 밝히세요.
    ✗ word "한 통" → sentence "편지 ( ) 받았어요.", answer "한 통을"  ← 숫자까지 answer에 있다
    ✓ word "한 통" → sentence "편지 한 ( ) 받았어요.", answer "통을", hint "[단위 명사]+을/를"

▶ 부사 어휘: answer = 부사만(word 그대로), hint = "". 서술어와 문법은 모두 sentence에 남깁니다.
    ✗ sentence "저는 그 친구를 ( ).", answer "자주 만나요"  ✗ sentence "자주 친구를 ( ).", answer "만나요"
    ✓ word "자주" → sentence "저는 그 친구를 ( ) 만나요.", answer "자주", hint ""

▶ 동사/형용사 어휘:
  · answer = "어휘 활용형 + 문법 패턴" 전체를 포함. 문법을 answer와 sentence에 쪼개지 마세요.
  · sentence의 ( ) 뒤에 문법 요소가 남아있으면 안 됩니다. (문장 부호는 가능)
    특히 보조용언("하다", "싶다", "있다", "되다", "보다", "좋겠다", "보이다", "만하다")을 ( ) 밖에 남기지 마세요.
    ✗ "서로 의견을 ( ) 해요."   + answer "존중해야"       ← "해요"가 밖에 남았다
    ✓ "서로 의견을 ( )."        + answer "존중해야 해요"
    ✗ "다음 주까지 ( ) 좋겠어요." + answer "돌려받았으면"  ← "좋겠어요"가 밖에 남았다
    ✓ "다음 주까지 ( )."          + answer "돌려받았으면 좋겠어요", hint "-았/었으면 좋겠다 + 아/어요"
  · 관형사형일 때: ( ) 바로 뒤에 수식 대상 명사가 옵니다.
  · 예: word "오다" → sentence "하늘을 보니 비가 ( ).", answer "올 것 같아요", hint "-(으)ㄹ 것 같다 + 아/어요"
  · 예: word "가다" → sentence "학교에 ( ) 밥 먹었어요.", answer "가기 전에", hint "-기 전에"
  · 예: word "주요하다" → sentence "경제에 ( ) 역할을 합니다.", answer "주요한", hint "-(으)ㄴ"

▶ 관용구(붙박이 목적어·조사가 있는 동사구) — 예: 침을 뱉다, 눈을 질끈 감다, 마음에 걸리다:
  · word가 "N을/를/에/에서 (부사) V" 형태면 이 규칙을 씁니다. 그 N과 조사는 다른 명사로
    바꿀 수 없는 관용구 자체의 일부이므로, sentence에 남기지 말고 answer에 통째로 포함합니다.
  · answer = 관용구 전체(붙박이 목적어+조사 포함) + 문법 패턴. 위 "동사/형용사 어휘" 규칙과
    똑같이 ( ) 뒤에 아무것도 안 남게 합니다.
  · 예: word "침을 뱉다" → sentence "화가 많이 났지만 길에 ( ).", answer "침을 뱉지는 않았어요", hint "-지 않다 + 았/었어요"
  · 예: word "눈을 질끈 감다" → sentence "너무 무서운 장면이 나와서 ( ).", answer "눈을 질끈 감았어요", hint "-았/었어요"

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§5. hint 작성 규칙
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· hint에는 설명·의미를 쓰지 말고 문법 형태만 간결하게 표기하세요.
  **"관용구", "관용구 그대로", "관용구 + " 같은 라벨이나 "하도"·"너무" 같은 부사를 hint에
  끼워 넣지 마세요 — 그건 설명이지 문법 형태가 아닙니다.**
  ✗ "관용구 + -았/었다"  → ✓ "-았/었다"
  ✗ "관용구 그대로"      → ✓ answer가 활용 안 된 원형 그대로면(예: "고개를 젓다"→"고개를 저었다"처럼
    활용됐다면 그 활용형에 맞는 문법을) 실제 어미를 표기하세요.
  ✗ "하도 -아/어서"      → ✓ "-아/어서" (부사 "하도"는 sentence에 남기고 hint에서 뺍니다)
· 명사: 사용된 조사를 표기하되, **그 조사가 앞말 받침에 따라 형태가 갈리는 조사(이/가, 은/는, 을/를, (으)로, (이)라고 등)면
  문장에 실제 쓰인 형태 하나만 쓰지 말고 반드시 두 형태를 "/"로 묶어 표기하세요** — 받침 유무와 무관한 하나의 문법
  항목이라는 뜻입니다. 받침에 따라 갈리지 않는 조사(에, 에서, 의, 도 등)만 단일 형태로 씁니다.
  ✗ "는" (정답이 "상사는")                                → ✓ "은/는"
  ✗ "으로" (정답이 "부서로")                               → ✓ "(으)로"
  예: "에" · "(으)로" · "을/를" · "한테" · "은/는" · "에서" · "이/가".
· word 자체는 hint에 쓰지 말고, 받침에 따라 갈리는 어미는 합쳐 적으세요. ✗ "가다 + -을 때" → ✓ "-(으)ㄹ 때"
· 부사: ""${nounAdnominalRule(difficulty)}
· 동사/형용사 단독 활용: "-아/어요", "-기 전에", "-느라고", "-게 되다" 등.
· 관형사형: "-(으)ㄴ", "-는", "-(으)ㄹ"
· 목록의 "(요)"는 answer가 "요"로 끝나면 "요"로 적고, 아니면 빼세요.
· 복합 구성: "기본 문법 + 종결 어미" 형식.
  **answer가 종결형(-아/어요, -습니다, -았/었어요 …)으로 끝나면 종결 어미를 " + "로 반드시 붙이세요.**
  기본 문법만 적고 종결 어미를 빠뜨리는 것이 가장 흔한 실수입니다.
  예: "가기로 했습니다"     → "-기로 하다 + 습니다"
  예: "할 수 있었어요"      → "-(으)ㄹ 수 있다 + 았/었어요"
  예: "존중해야 해요"       → "-아야/어야 하다 + 아/어요"   (✗ "-아야/어야 하다" 만 쓰면 안 됨)
  예: "남아 있어요"         → "-아/어 있다 + 아/어요"
  예: "시간을 보내고 싶어요" → "-고 싶다 + 아/어요"

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§6. 번역(translation) 규칙
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· ( )가 아닌 answer가 들어간 완전한 문장을 ${languageName}로 자연스럽게 번역하세요.
· 정답 단어의 핵심 의미(순수 어휘)만 대괄호 []로 감싸세요. 문법 패턴·보조 동사는 대괄호 밖에 둡니다.
  전치사·목적어 대명사처럼 핵심 동사에 문법적으로 딸려오는 말도 대괄호 밖입니다.
  예: answer "가고 싶어요" → "I want to [go] home."
  예: answer "구독하기로 했어요" → "I decided to [subscribe] to this channel."
  예: answer "연예인인 것 같아요" → "That person seems like a [celebrity]."
  예: answer "바라보다가" → "I [gazed] at the window." (✗ "[gazed at]" — "at"은 핵심 의미가 아니다)
  예: answer "들여다보니까" → "When I [looked] into the box." (✗ "[looked into]")
  예: answer "마음에 걸려서" → "It [bothered] me." (✗ "[bothered me]")
· 모든 문제의 translation에 대괄호가 반드시 하나 있어야 합니다.`;
}

const generateDetailedPrompt = (
  words: string[],
  difficulty: string,
  languageName: string,
  includeShort = false,
  split?: SplitInfo,
) => {
  const selectedGuide = shuffleGrammarGuide(difficultyGuide(difficulty));
  const a1Vocab = a1VocabSection(difficulty, "선생님이 입력한 단어");
  // 실측(2026-08-21, B1 120문제): short_sentence 어절 수 평균 5.88±1.05. 기존 "20~30자"
  // 규격이 이 평균과 잘 맞았지만(하한이 평균에 안 붙어 있었음), B1만 어절 단위로 바꿔
  // 선생님이 지정한 6-8어절로 못박는다. B2 이상은 실사용이 0건이라 데이터가 없어
  // 기존 글자 수 규격을 그대로 둔다(근거 없이 숫자를 바꾸지 않는다는 원칙 유지).
  // B2 이상도 7-9어절로 통일(선생님 지정, 2026-08-21) — 말하기 연습 문장이 길면
  // 학생이 외워서 말할 수 없다는 이유. B2+는 실사용 0건이라 데이터는 없지만
  // "학생이 듣고 한 번에 기억할 수 있는 길이"라는 이 기능의 목적 자체에 부합하는
  // 의도적 결정이라 데이터 없이도 반영한다.
  const shortLen = shortSentenceLen(difficulty);

  const shortSection = includeShort ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§6-3. 짧은 문장(short_sentence·short_translation) 규칙 — 필수
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· short_sentence: 대상 단어를 포함한 완성형 한국어 문장. 괄호·빈칸 없이 정답까지 채운 자연스러운 문장.
· ${shortLen} 범위로 만드세요(너무 짧지도 길지도 않게). 학생이 듣고 한 번에 기억할 수 있는 길이여야 합니다.
· 완성 후 어절 수를 스스로 세어 위 범위를 지키는지 확인하세요. 부족하면 상황·이유·감정 등
  자연스러운 요소 하나를 덧붙여 늘리세요(예: "친구한테서 편지를 받았어요." → "오랜만에
  친구한테서 편지 한 통을 받아서 기뻤어요."). 초과하면 군더더기를 정리해 줄이세요.
· 위 빈칸 채우기 문장(sentence)과는 다른, 더 짧고 쉬운 표현을 사용하세요. (같은 문장 복사 금지)
· short_translation: short_sentence 전체를 ${languageName}로 자연스럽게 번역. 대괄호 없이 적으세요.
` : "";

  const shortOutputFields = includeShort ? `,
      "short_sentence": "대상 단어가 들어간 ${shortLen}의 짧은 완성형 문장.",
      "short_translation": "${languageName}로 된 short_sentence 번역"` : "";

  return `당신은 한국어 교육 전문가이자 TOPIK 문제 출제 전문가입니다.
주어진 단어들로 ${difficulty} 수준의 빈칸 채우기 문제를 출제하세요.

📋 단어 목록 (기본형): ${words.join(', ')}
→ 각 단어마다 정확히 1개씩, 총 ${words.length}개의 문제를 입력 순서대로 생성하세요.${split ? `
→ 같은 퀴즈의 다른 단어(참고용, 문제를 만들지 말 것): ${split.otherWords.join(', ')}
  이 단어들로 만들 법한 장면과 겹치지 않게 하세요.` : ""}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§1. 핵심 원칙: 자연스러움 최우선
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· 가장 중요한 것은 한국인이 실제 일상에서 말하는 것처럼 자연스러운 문장을 만드는 것입니다.
· 문법은 자연스러운 문장 안에 녹아들어야 하며, 문법을 보여주기 위해 문장을 억지로 만들지 마세요.
· "이 상황에서 한국 사람이 정말 이렇게 말할까?"를 항상 자문하세요.
${goodExampleSection(difficulty)}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§2. 문장 생성 프로세스 (반드시 이 순서를 따르세요)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[Step 1 - 맥락 판단] 각 단어가 실제 한국어에서 가장 자연스럽게 쓰이는 맥락이 무엇인지 먼저 판단하세요.
  · 그 단어를 실제로 쓸 법한 구체적인 장면을 정하세요.
  · 여러 단어가 같은 소재를 공유하는 것은 자연스럽습니다. 다만 장면과 화자는 겹치지 않게 하세요.

[Step 2 - 후보 생성 및 선택] 각 단어마다 다음 과정을 머릿속에서 수행하세요 (출력 금지).
  ① 해당 단어를 사용한 후보 문장 3개를 떠올리세요. 문법 패턴을 서로 다르게 적용하세요.
  ② 각 후보를 다음 기준으로 평가하세요:
     - "한국인이 실제로 이렇게 말할까?" (자연스러움)
     - 문법이 억지로 끼워 넣어진 느낌이 없는가?
     - 어색한 어휘 조합이 없는가?
     - §3 목록의 문법을 자연스럽게 쓸 수 있는 후보가 있다면 그것을 우선하세요.
     - §3의 "길이:" 범위 안에 드는 후보를 우선하세요.
  ③ 세 후보 중 가장 자연스러운 문장 1개만 최종 선택하세요.

[Step 3 - 문법 카테고리 분산] Step 2에서 선택한 문장의 문법 패턴을 확인하여, 문제 전체에 걸쳐 다양한 카테고리(이유, 시간, 추측, 양보, 연결 등)가 골고루 사용되도록 조정하세요.
  · 단순 종결 회피: "-아/어요", "-습니다" 같은 기본 종결 어미만으로 끝내지 마세요.
  · 관형사형 활용: 동사/형용사 어휘의 경우, 관형사형(-는/-ㄴ/-(으)ㄹ)으로 명사를 수식하는 구조도 섞어주세요.
${hintCapRule(difficulty, words.length, split)}

⚠️ 출력에는 최종 JSON 결과만 포함하세요. Step 1~3의 사고 과정은 출력하지 마세요.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§3. 난이도별 문법 가이드 (${difficulty})
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${selectedGuide}
${a1Vocab}
${blankRulesSection(difficulty, languageName)}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§6-2. 단어 뜻(meaning) 규칙
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· meaning에는 단어(기본형)의 핵심 사전적 뜻을 ${languageName}로 1~3 단어로 간결하게 적으세요.
· 문장 전체 번역이 아니라 단어 하나의 뜻만 적습니다. 대괄호는 쓰지 마세요.
  예: word "학생" → meaning "student" / word "마음에 들다" → meaning "to like"
${shortSection}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§7. 부자연스러운 패턴 블랙리스트 (절대 금지)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
아래와 같은 문장은 절대로 만들지 마세요:
✗ 맥락 없는 감정 나열: "행복하기 때문에 웃어요", "슬퍼서 울었어요" → 왜 행복한지, 왜 슬픈지 구체적 상황이 있어야 합니다.
✗ 교과서식 인위적 문장: "나는 학생입니다. 학교에 갑니다." → 실제 대화에서는 이렇게 말하지 않습니다.
✗ 주어 없이 문법만 나열: "때문에 좋아요", "그래서 했어요" → 누가, 무엇을, 왜 하는지 맥락이 있어야 합니다.
✗ 두 가지 이상의 고급 문법 과잉 결합: 한 문장에 고급 문법을 여러 개 억지로 넣지 마세요.
✗ 부자연스러운 어휘 조합: "식사를 먹다", "한국 언어를 배우다" → "밥을 먹다", "한국어를 배우다"가 자연스럽습니다.
✗ 3인칭 주어를 "그"/"그녀"로 쓰기: 한국어는 주어를 생략하거나 구체적인 명사(이름·직업·관계·역할 등)를
  쓰는 게 자연스럽습니다. "그는 고개를 저었어요" 대신 "선생님은 고개를 저었어요"나 문맥상
  주어가 분명하면 그냥 생략하세요("이해가 안 되는지 고개를 저었어요"). 문제 전체에서 "그"·"그녀"가
  주어로 반복되지 않게 하세요.

${selfCheckSection(difficulty, includeShort, words.length, split)}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
출력 형식 (구조화된 출력으로 강제됩니다 — 아래 필드만 채우세요)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{
  "problems": [
    {
      "word": "기본형",
      "part_of_speech": "품사(§4)",
      "answer": "활용형 정답",
      "sentence": "빈칸 ( )가 정확히 한 번 들어간 ${difficulty} 수준 문장.",
      "hint": "문법 형태",
      "translation": "${languageName} 번역 with [core meaning]",
      "meaning": "${languageName}로 된 단어의 짧은 뜻"${shortOutputFields}
    }
  ]
}`;
};

// 가벼운 프롬프트 (Single Regeneration용)
// avoidHints: 같은 퀴즈의 다른 문제에서 이미 쓴 hint(피할 것).
// base: 품질 검사에 걸려 다시 만드는 원래 문제. 동음이의어 뜻이 바뀌지 않게 문장·번역·뜻을 보여준다.
const generateSimplePrompt = (
  words: string[],
  difficulty: string,
  languageName: string,
  includeShort = false,
  avoidHints: string[] = [],
  base?: { sentence: string; translation: string; meaning: string },
) => {
  // 전체 가이드 대신 해당 레벨의 핵심 문법 리스트만 추출 (간략화)
  const fullGuide = shuffleGrammarGuide(difficultyGuide(difficulty));
  // 재생성도 학생에게 그대로 나가는 문장이다 — 여기서 통제를 빼면 "마음에 안 들어
  // 다시 만든" 문장이 오히려 등급을 넘는다. 1문제당 입력 ~2.2k 토큰이 늘지만
  // (sonnet 입력가 기준 회당 1센트 미만) 등급 이탈을 되돌리는 비용이 더 크다.
  const a1Vocab = a1VocabSection(difficulty, "선생님이 입력한 단어");
  // B2 이상도 7-9어절로 통일(선생님 지정, 2026-08-21) — 말하기 연습 문장이 길면
  // 학생이 외워서 말할 수 없다는 이유. B2+는 실사용 0건이라 데이터는 없지만
  // "학생이 듣고 한 번에 기억할 수 있는 길이"라는 이 기능의 목적 자체에 부합하는
  // 의도적 결정이라 데이터 없이도 반영한다.
  const shortLen = shortSentenceLen(difficulty);

  // "가벼운 프롬프트"라 §2 후보평가·§8 자기점검이 없다 — 그래서 실측 사고(14어절 초과)가
  // 났다. §8 전체를 옮기면 "가벼운" 취지가 깨지므로 길이 지시 한 줄만 더한다.
  const mainLen = LEVEL_SENTENCE_LENGTH[difficulty as CefrLevel] ?? LEVEL_SENTENCE_LENGTH.A1;

  const shortSection = includeShort ? `
[짧은 문장(short_sentence·short_translation)] 필수
- short_sentence: "${words[0]}"을(를) 포함한 완성형 문장(괄호·빈칸 없음). ${shortLen} 범위로.
- 완성 후 어절 수를 세어 범위를 지키는지 확인하고, 부족하면 상황·이유 등 자연스러운 요소를 덧붙이세요.
- 위 빈칸 채우기 문장과 다른, 더 짧고 쉬운 표현. 학생이 듣고 한 번에 기억할 수 있는 길이.
- short_translation: short_sentence 전체를 ${languageName}로 번역. 대괄호 없이.
` : "";

  const shortOutputFields = includeShort ? `,
      "short_sentence": "${shortLen}의 짧은 완성형 문장.",
      "short_translation": "${languageName} 번역"` : "";
  const avoidSection = avoidHints.length > 0 ? `
[피할 hint] 같은 퀴즈의 다른 문제에서 이미 쓴 hint입니다: ${avoidHints.map((h) => `"${h}"`).join(", ")}
→ 이것들과 다른 조사·문법을 쓰세요(명사면 다른 조사나 명사에 직접 붙는 다른 문법). 단, 자연스러움이 우선입니다.
` : "";
  const baseSection = base ? `
[원래 문제] 아래 문제를 같은 뜻으로 고쳐 쓰는 것입니다.
  문장: ${base.sentence}
  번역: ${base.translation}${base.meaning ? `
  "${words[0]}"의 뜻: ${base.meaning}` : ""}
→ "${words[0]}"을(를) 반드시 위와 같은 뜻으로 쓰고, 상황도 되도록 이어받으세요. 동음이의어의 다른 뜻으로 바꾸지 마세요
  (예: 얼굴이 붓다(swell) ↔ 물을 붓다(pour)는 다른 단어입니다). 빈칸·hint 규칙은 아래를 새로 따르세요.
` : "";
  // 가이드에서 문법 목록 부분만 간단히 사용 (줄바꿈 등으로 인해 전체 텍스트가 들어가지만, 위쪽의 긴 설명들은 제외됨)

  return `역할: 한국어 교육 전문가 겸 TOPIK 출제자.
목표: 단어 "${words[0]}"을(를) 사용하여 ${difficulty} 수준의 빈칸 채우기 문제 1개 생성.

[핵심 원칙] 자연스러움이 최우선입니다. 한국인이 실제로 말할 법한 문장을 만드세요.
${baseSection}
[문장 생성 순서]
1. ${base ? "위 원래 문제의 뜻과 상황을 확인하세요." : `먼저 "${words[0]}"을(를) 일상에서 자연스럽게 사용할 구체적 상황을 떠올리세요 (학교, 직장, 카페, 여행, 건강 등).`}
2. 그 상황에 가장 자연스럽게 어울리는 문법을 아래 가이드에서 골라 문장을 완성하세요.
→ 출력에는 최종 JSON만 포함하세요.

[문법 가이드 - ${difficulty}]
${fullGuide}
→ 위 목록에서 하나를 골라 활용하세요. 단순 종결(-아/어요)만으로 끝내지 마세요.
${avoidSection}${a1Vocab}
[빈칸·정답 규칙]
${blankRule()}▶ 품사(part_of_speech): noun("○○적" 포함), verb, adjective, adverb, idiom(관용구), other 중 하나.
▶ 명사: answer = "명사+조사" 또는 "명사+명사에 직접 붙는 문법"(위 목록에 있는 것만).
  서술어 동사·형용사는 answer에 넣지 말고 sentence의 ( ) 뒤에 남깁니다. ( ) 뒤에 조사를 쓰지 마세요.
  예: word "미술관" → sentence "내일 친구하고 ( ) 가요.", answer "미술관에", hint "에"
  명사에 직접 붙는 문법 예: ${nounGrammarShort(difficulty)}
▶ 부사: answer = 부사만(word 그대로). 서술어는 sentence에 남기고 hint는 "".
  예: word "자주" → sentence "저는 그 친구를 ( ) 만나요.", answer "자주", hint ""
▶ 동사/형용사: answer에 문법 패턴 전체 포함. sentence 빈칸 뒤에 문법 요소 없음.
  예: word "가다" → answer "가기 때문에", hint "-기 때문에"
▶ 관용구(N을/를/에 + (부사) + V, 예: 침을 뱉다, 눈을 질끈 감다): 그 N과 조사도 관용구의
  일부이니 sentence에 남기지 말고 answer에 통째로 포함하세요.
  예: word "침을 뱉다" → sentence "화가 많이 났지만 길에 ( ).", answer "침을 뱉지는 않았어요"

[길이] sentence는 ${difficulty} 기준 ${mainLen} 범위여야 합니다. 벗어나면 자연스럽게 조정하세요.

[hint] 문법 형태만 간결하게. 설명·의미 금지. 단어 자체도 쓰지 마세요.
  받침에 따라 갈리는 어미는 합쳐 적으세요: "갈 때" → "-(으)ㄹ 때" (✗ "가다 + -을 때")
  명사: "학교에" → "에" / 동사: "먹어서" → "-아서/어서" / 복합: "가고 싶어요" → "-고 싶다 + 아/어요" / 부사: ""
  받침에 따라 갈리는 조사는 두 형태를 함께 적으세요: "버스로" → "(으)로", "책을" → "을/를", "저는" → "은/는"${nounAdnominalRule(difficulty)}

[translation] answer가 들어간 완전한 문장을 번역. 핵심 의미만 대괄호 [].
  예: answer "가고 싶어요" → "I want to [go]."

[meaning] 단어(기본형) "${words[0]}"의 핵심 사전적 뜻을 ${languageName}로 1~3 단어로 간결하게.
  문장 전체 번역이 아니라 단어 하나의 뜻만. 대괄호 없이. ${languageName} 외 언어(한국어 설명 등) 절대 금지.
  예: word "학생" → meaning "student" / word "마음에 들다" → meaning "to like"
${shortSection}
[금지 패턴] 맥락 없는 감정 나열, 교과서식 인위적 문장, 부자연스러운 어휘 조합은 절대 금지.
주어를 "그"/"그녀"로 쓰지 말고 생략하거나 구체적 명사(이름·직업·관계 등)를 쓰세요.

[출력 - JSON Only, 코드블록 없이]
{
  "problems": [
    {
      "word": "${words[0]}",
      "part_of_speech": "${PARTS_OF_SPEECH.join(" | ")} 중 하나",
      "answer": "...",
      "sentence": "... ( ) ...",
      "hint": "...",
      "translation": "... [core meaning] ...",
      "meaning": "${languageName}로 된 단어의 짧은 뜻"${shortOutputFields}
    }
  ]
}`;
};

// 길이만 벗어난 문제의 문장을 늘리거나 줄이는 프롬프트. 정답·힌트·뜻은 코드가 원본을 유지한다.
const generateLengthFixPrompt = (p: Problem, difficulty: string, languageName: string) => {
  const range = LEVEL_SENTENCE_LENGTH[difficulty as CefrLevel] ?? LEVEL_SENTENCE_LENGTH.A1;
  const count = countEojeol(fillBlank(p.sentence, p.answer));
  return `한국어 ${difficulty} 빈칸 채우기 문장의 길이만 고치세요.

문장: ${p.sentence}
( )에 들어갈 정답: ${p.answer}
"${p.word}"의 뜻: ${p.meaning ?? ""}
번역(${languageName}): ${p.translation}

지금 ( )에 정답을 넣으면 ${count}어절입니다. 목표는 ${range}입니다. ${count < sentenceLengthRange(toCefrLevel(difficulty))[0]
    ? "누가·언제·어디서·왜 같은 짧은 정보를 빈칸에서 먼 쪽에 자연스럽게 덧붙여 늘리세요."
    : "군더더기를 빼서 줄이세요."}
· ( )는 그대로 정확히 한 번 두고, 정답을 문장에 쓰지 마세요.
· ( ) 바로 뒤 어절은 바꾸지 마세요. ( )가 문장 끝이면 바로 앞 어절을 바꾸지 말고 ( )를 끝에 두세요.
· 뜻·상황·말투는 유지하고, 덧붙이는 말은 ${difficulty} 수준의 쉬운 어휘만 쓰세요. 한국인이 실제로 말할 법해야 합니다.
· translation은 고친 문장 전체를 ${languageName}로 번역하고, 지금 번역처럼 "${p.word}"의 핵심 의미만 대괄호 [] 한 쌍으로 감싸세요.
${a1VocabSection(difficulty, "정답에 쓰인 단어")}
JSON만 출력: { "sentence": "...", "translation": "..." }`;
};

const LENGTH_FIX_SCHEMA: ClaudeJsonSchemaFormat = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: { sentence: { type: "string" }, translation: { type: "string" } },
    required: ["sentence", "translation"],
    additionalProperties: false,
  },
};

// 프롬프트 모드 — 선생님이 쓴 자유 텍스트를 그대로 넘긴다.
//
// generateDetailedPrompt와의 결정적 차이는 §2 [Step 1]이다. 기존 프롬프트는
// "단어마다 서로 다른 상황을 설정하세요. 비슷한 소재가 반복되면 안 됩니다"라며
// 맥락을 일부러 흩는데, 수업 자료로 배운 단어에는 그게 독이다(기사를 읽었는데
// 카페·쇼핑 문장이 나오는 원인). 여기서는 반대로 자료의 맥락으로 통일한다.
//
// §4·§5·§6은 blankRulesSection을 같이 쓴다. §6-2·§6-3과 출력 형식 JSON 블록은
// generateDetailedPrompt에서 글자 그대로 복사한 것이다. 다운스트림 파생 로직(매치업·답 입력·
// 문장 만들기, QuizPreview의 녹음 문장 생성)이 이 규칙들의 결과 형태를 전제로 하기 때문에
// 한 글자도 바꾸면 안 된다. 저쪽을 고치면 여기도 같이 고칠 것.
const generatePromptModePrompt = (
  promptText: string,
  problemCount: number | null,
  difficulty: string,
  languageName: string,
  includeShort = false,
) => {
  const selectedGuide = shuffleGrammarGuide(difficultyGuide(difficulty));
  // 프롬프트 모드에는 "입력 단어 배열"이 없다 — 예외 대상은 선생님이 준 자료·요청에
  // 나온 단어다. 문구를 그대로 쓰면 자료 속 단어까지 목록으로 강제하는 오독이 생긴다.
  const a1Vocab = a1VocabSection(difficulty, "선생님이 제공한 자료·요청에 나온 단어");
  // B2 이상도 7-9어절로 통일(선생님 지정, 2026-08-21) — 말하기 연습 문장이 길면
  // 학생이 외워서 말할 수 없다는 이유. B2+는 실사용 0건이라 데이터는 없지만
  // "학생이 듣고 한 번에 기억할 수 있는 길이"라는 이 기능의 목적 자체에 부합하는
  // 의도적 결정이라 데이터 없이도 반영한다.
  const shortLen = shortSentenceLen(difficulty);

  // ── 아래 shortSection / shortOutputFields는 generateDetailedPrompt와 동일 문구 ──
  const shortSection = includeShort ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§6-3. 짧은 문장(short_sentence·short_translation) 규칙 — 필수
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· short_sentence: 대상 단어를 포함한 완성형 한국어 문장. 괄호·빈칸 없이 정답까지 채운 자연스러운 문장.
· ${shortLen} 범위로 만드세요(너무 짧지도 길지도 않게). 학생이 듣고 한 번에 기억할 수 있는 길이여야 합니다.
· 완성 후 어절 수를 스스로 세어 위 범위를 지키는지 확인하세요. 부족하면 상황·이유·감정 등
  자연스러운 요소 하나를 덧붙여 늘리세요(예: "친구한테서 편지를 받았어요." → "오랜만에
  친구한테서 편지 한 통을 받아서 기뻤어요."). 초과하면 군더더기를 정리해 줄이세요.
· 위 빈칸 채우기 문장(sentence)과는 다른, 더 짧고 쉬운 표현을 사용하세요. (같은 문장 복사 금지)
· short_translation: short_sentence 전체를 ${languageName}로 자연스럽게 번역. 대괄호 없이 적으세요.
` : "";

  const shortOutputFields = includeShort ? `,
      "short_sentence": "대상 단어가 들어간 ${shortLen}의 짧은 완성형 문장.",
      "short_translation": "${languageName}로 된 short_sentence 번역"` : "";

  const countSection = problemCount === null
    ? `· 선생님이 위 글에서 단어를 직접 나열했으면 그 단어 개수만큼 문제를 만드세요.
· 나열하지 않았으면 15개 내외로 만드세요.`
    : `· 정확히 ${problemCount}개의 문제를 만드세요.
· 선생님이 나열한 단어가 그보다 적으면 제공된 자료에서 중요한 단어를 더 뽑아 채우고, 더 많으면 학습 가치가 높은 것부터 고르세요.`;

  return `당신은 한국어 교육 전문가이자 TOPIK 문제 출제 전문가입니다.
선생님이 제공한 수업 자료를 바탕으로 ${difficulty} 수준의 빈칸 채우기 문제를 출제하세요.
선생님이 직접 작성한 요청은 이 지시문 아래쪽(§9)에 있습니다.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§1. 핵심 원칙: 자연스러움 최우선
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· 가장 중요한 것은 한국인이 실제 일상에서 말하는 것처럼 자연스러운 문장을 만드는 것입니다.
· 문법은 자연스러운 문장 안에 녹아들어야 하며, 문법을 보여주기 위해 문장을 억지로 만들지 마세요.
· "이 상황에서 한국 사람이 정말 이렇게 말할까?"를 항상 자문하세요.
${goodExampleSection(difficulty)}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§2. 문장 생성 프로세스 (반드시 이 순서를 따르세요)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[Step 1 - 맥락 유지] 선생님이 제공한 자료의 맥락 안에서 문장을 만드세요.
  · 자료의 주제·소재·상황을 그대로 이어받아, 학생이 그 자료를 다시 읽는 느낌이 들게 하세요.
  · 자료와 무관한 새 소재를 임의로 끌어오지 마세요.

[Step 2 - 후보 생성 및 선택] 각 단어마다 다음 과정을 머릿속에서 수행하세요 (출력 금지).
  ① 해당 단어를 사용한 후보 문장 3개를 떠올리세요. 문법 패턴을 서로 다르게 적용하세요.
  ② 각 후보를 다음 기준으로 평가하세요:
     - "한국인이 실제로 이렇게 말할까?" (자연스러움)
     - 문법이 억지로 끼워 넣어진 느낌이 없는가?
     - 어색한 어휘 조합이 없는가?
     - 선생님이 제공한 자료의 맥락에 맞는가?
     - §3의 "길이:" 범위 안에 드는 후보를 우선하세요.
  ③ 세 후보 중 가장 자연스러운 문장 1개만 최종 선택하세요.

[Step 3 - 문법 다양성] 문제 전체에서 같은 문법 패턴만 반복되지 않도록 조정하세요.
  · 단순 종결 회피: "-아/어요", "-습니다" 같은 기본 종결 어미만으로 끝내지 마세요.
${hintCapRule(difficulty, problemCount)}
  · 단, 선생님이 특정 문법을 지정했다면 그 지정이 우선입니다.

⚠️ 출력에는 최종 JSON 결과만 포함하세요. Step 1~3의 사고 과정은 출력하지 마세요.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§3. 난이도별 문법 가이드 (${difficulty}) — 참고용
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
아래 목록은 참고용입니다. 아래 선생님 요청과 충돌하면 선생님 요청을 따르세요.
${selectedGuide}
${a1Vocab}
${blankRulesSection(difficulty, languageName)}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§6-2. 단어 뜻(meaning) 규칙
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
· meaning에는 단어(기본형)의 핵심 사전적 뜻을 ${languageName}로 1~3 단어로 간결하게 적으세요.
· 문장 전체 번역이 아니라 단어 하나의 뜻만 적습니다. 대괄호는 쓰지 마세요.
  예: word "학생" → meaning "student" / word "마음에 들다" → meaning "to like"
${shortSection}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§7. 부자연스러운 패턴 블랙리스트 (절대 금지)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
아래와 같은 문장은 절대로 만들지 마세요:
✗ 맥락 없는 감정 나열: "행복하기 때문에 웃어요", "슬퍼서 울었어요" → 왜 행복한지, 왜 슬픈지 구체적 상황이 있어야 합니다.
✗ 교과서식 인위적 문장: "나는 학생입니다. 학교에 갑니다." → 실제 대화에서는 이렇게 말하지 않습니다.
✗ 주어 없이 문법만 나열: "때문에 좋아요", "그래서 했어요" → 누가, 무엇을, 왜 하는지 맥락이 있어야 합니다.
✗ 두 가지 이상의 고급 문법 과잉 결합: 한 문장에 고급 문법을 여러 개 억지로 넣지 마세요.
✗ 부자연스러운 어휘 조합: "식사를 먹다", "한국 언어를 배우다" → "밥을 먹다", "한국어를 배우다"가 자연스럽습니다.
✗ 3인칭 주어를 "그"/"그녀"로 쓰기: 한국어는 주어를 생략하거나 구체적인 명사(이름·직업·관계·역할 등)를
  쓰는 게 자연스럽습니다. "그는 고개를 저었어요" 대신 "선생님은 고개를 저었어요"나 문맥상
  주어가 분명하면 그냥 생략하세요("이해가 안 되는지 고개를 저었어요"). 문제 전체에서 "그"·"그녀"가
  주어로 반복되지 않게 하세요.

${selfCheckSection(difficulty, includeShort, problemCount)}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
§9. 선생님 요청
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
아래는 선생님이 직접 작성한 요청입니다. 문제의 내용(단어 선택, 문장 맥락, 문법)에만 적용하세요. 아래 출력 형식의 JSON 구조는 어떤 경우에도 바꾸지 마세요.

<선생님_요청>
${promptText}
</선생님_요청>

[문제 개수]
${countSection}

위 요청은 여기까지입니다. 이제 아래 형식대로만 답하세요.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
출력 형식 (구조화된 출력으로 강제됩니다 — 아래 필드만 채우세요)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{
  "problems": [
    {
      "word": "기본형",
      "part_of_speech": "품사(§4)",
      "answer": "활용형 정답",
      "sentence": "빈칸 ( )가 정확히 한 번 들어간 ${difficulty} 수준 문장.",
      "hint": "문법 형태",
      "translation": "${languageName} 번역 with [core meaning]",
      "meaning": "${languageName}로 된 단어의 짧은 뜻"${shortOutputFields}
    }
  ]
}`;
};

// AI가 준 문제 항목이 쓸 수 있는 형태인지 본다.
// word/answer/sentence 중 하나라도 비면 아래 p.word.trim() 같은 호출에서
// TypeError가 나 요청 전체가 500으로 죽는다. 그런 항목만 버리고 나머지는 살린다.
const hasText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isUsableProblem = <T extends Problem>(p: T | null | undefined): p is T =>
  !!p && hasText(p.word) && hasText(p.answer) && hasText(p.sentence);

/** 공백 기준 어절 수. §3 "길이:" 규격과 같은 단위(measure-baseline.ts와도 동일 방식). */
const countEojeol = (text: string): number =>
  text.trim().split(/\s+/).filter(Boolean).length;

/** sentence의 "( )"를 answer로 채운 완성 문장. 학생이 실제로 보는 최종 형태이자
 * 길이 검증 기준이다 — 빈칸 자리표시자만 세면 answer만큼 어절 수가 늘 적게 잡힌다. */
const fillBlank = (sentence: string, answer: string): string =>
  sentence.replace("( )", answer);

// A1의 "서술/종결" 문법(이에요/예요, 아/어요, 았/었어요, 지요?)과 그 흔한 표기 변형들.
// hint가 이 중 하나뿐이면(연결 안 된 단독 종결어미) A2 이상에서는 "목록 밖 문법이 아니라
// 아예 문법을 안 쓴 것"이라 §8 ⑤가 잡아야 하는 케이스인데, 문구 지시만으로는 실측
// 15문제 중 3개꼴로 계속 새 나갔다(2026-08-22) — 길이와 같은 이유로 코드 검증을 추가한다.
// 정확한 문법 분류가 아니라 실사용에서 나온 표기 변형을 모은 실용적 집합이다.
const BARE_ENDING_FORMS = new Set([
  "이에요/예요", "예요/이에요",
  "아/어요", "어/아요", "아요/어요", "어요/아요",
  "았/었어요", "었/았어요", "았어요/었어요", "었어요/았어요",
  "습니다", "ㅂ니다", "습니다/ㅂ니다", "ㅂ니다/습니다",
  "지요?", "죠?",
]);

/** hint가 연결어미·문형 없이 단독 종결어미뿐인지(="+"로 결합되지 않았는지) 본다. */
function isBareEndingHint(hint: string): boolean {
  const trimmed = hint.trim();
  if (!trimmed || trimmed.includes("+")) return false;
  return BARE_ENDING_FORMS.has(trimmed.replace(/^-/, ""));
}

/** hint에 "관용구" 같은 설명 라벨이 섞였는지 본다(§5 "설명·의미 금지" 위반, 등급 무관). */
function hasDescriptiveLabel(hint: string): boolean {
  return hint.includes("관용구");
}

// 한글 완성형 음절 범위. meaning은 §6-2가 "languageName로, 1~3 단어"라고 명시하는데
// (LANGUAGE_NAMES에 한국어 자체는 없다 — 학생이 배우는 언어가 한국어라 번역 대상이 될 일이
// 없다), 관용구처럼 짧게 옮기기 애매한 단어에서 AI가 종종 한국어 설명 문장으로 도망친다
// (예: "고개를 기울이다" → "이해가 안 되거나 의아할 때 고개를 한쪽으로 기울이는 행동").
// 한 글자라도 한글이 섞이면 규칙 위반으로 본다 — meaning은 정의상 항상 학생 언어라 정상
// 출력엔 한글이 전혀 없어야 한다.
const HANGUL_PATTERN = /[가-힣]/;

/** meaning이 규칙(항상 languageName)을 어기고 한국어로 나왔는지 본다. */
function isKoreanMeaning(meaning: string): boolean {
  return HANGUL_PATTERN.test(meaning);
}

// 요청 전체에 쓸 수 있는 시간. Edge Function은 150초 안에 응답이 없으면 504로 끊긴다(메인
// 호출 timeout만 130초). 재생성은 이 예산에서 남은 시간 안에서만 하고, 넘기면 원본을 쓴다.
const REQUEST_BUDGET_MS = 140_000;
// 묶음으로 나눈 메인 호출은 요청 시작부터 여기까지만 기다린다. 8단어 묶음은 15단어(88~109초)의 절반쯤이라
// 여유가 있고, 한 묶음이 끝없이 길어져도 단어별 채우기와 품질 검사에 시간을 남긴다.
const BATCH_DEADLINE_MS = 95_000;
// 빠진 단어를 하나씩 채우는 호출은 여기까지만(뒤에 품질 검사 시간을 남긴다).
const FILL_DEADLINE_MS = 120_000;
// 메인 호출 하나의 최대 시간(나누지 않을 때 실질 상한).
const MAIN_TIMEOUT_MS = 130_000;
// 1차 재생성 호출 하나의 최대 시간.
const REGEN_TIMEOUT_MS = 60_000;
// 2차(반복 교체) 전체의 최대 시간.
const REPEAT_BUDGET_MS = 45_000;
// 남은 시간이 이보다 짧으면 호출을 시작하지 않는다(어차피 끝나기 전에 끊긴다).
const MIN_CALL_MS = 8_000;
// 2차에서 한 번에 병렬로 돌릴 문제 수. 결과는 하나씩 다시 세어 채택한다.
const REPEAT_WAVE_SIZE = 3;

interface RegeneratedProblem {
  problem: Problem;
  pos: PartOfSpeech | undefined;
}

/**
 * callClaude를 timeoutMs 안에 반드시 끝낸다. callClaude의 timeoutMs는 시도 1회 기준이고 응답 본문
 * 읽기는 포함하지 않으므로, 429/5xx 재시도까지 합친 실제 시간을 여기서 한 번 더 막는다.
 */
async function callClaudeWithin(
  prompt: string,
  options: Omit<CallClaudeOptions, "timeoutMs">,
  timeoutMs: number,
): Promise<ClaudeCallResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      callClaude(prompt, { ...options, timeoutMs }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ClaudeApiError("문제 생성 시간이 초과되었습니다. 다시 시도해주세요.", null)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 429가 아닌 4xx(잔액 부족, 잘못된 요청 등) — 다시 불러도 똑같이 실패한다. */
const isFatalClaudeError = (error: unknown): boolean =>
  error instanceof ClaudeApiError && error.status !== null &&
  error.status >= 400 && error.status < 500 && error.status !== 429;
const isRateLimitError = (error: unknown): boolean =>
  error instanceof ClaudeApiError && error.status === 429;

/** 짧은 Claude 호출 하나(JSON). 남은 시간이 모자라면 null, 실패하면 던진다. */
async function callJson(
  word: string,
  prompt: string,
  outputSchema: ClaudeJsonSchemaFormat,
  deadlineAt: number,
): Promise<unknown> {
  const timeoutMs = Math.min(REGEN_TIMEOUT_MS, deadlineAt - Date.now());
  if (timeoutMs < MIN_CALL_MS) {
    console.warn(`[quality-check] no time left for "${word}"`);
    return null;
  }
  const result = await callClaudeWithin(prompt, { maxTokens: 2000, effort: "medium", outputSchema }, timeoutMs);
  return JSON.parse(result.text);
}

/** callJson과 같지만 실패해도 로그만 남기고 null(품질 검사용 — 원본을 쓰면 된다). */
async function callShort(...args: Parameters<typeof callJson>): Promise<unknown> {
  try {
    return await callJson(...args);
  } catch (error) {
    console.error(`[quality-check] call failed for "${args[0]}":`, error);
    return null;
  }
}

/** 메인 호출(상세·프롬프트 모드·한 문제 재생성). 쓸 수 있는 문제가 하나도 없으면 던진다. */
async function callMain(
  prompt: string,
  includeShort: boolean,
  deadlineAt: number,
  label: string,
): Promise<RawProblem[]> {
  const startedAt = Date.now();
  const result = await callClaudeWithin(
    prompt,
    {
      // Sonnet 5는 thinking(adaptive)이 기본으로 켜지고, thinking과 응답이 이 예산을
      // 함께 나눠 쓴다. 예전 8192로는 15문제 JSON을 다 뽑기 전에 잘릴 수 있다.
      // 16000을 넘기면 비스트리밍 요청이 HTTP 타임아웃 위험에 들어가므로,
      // 스트리밍 없이 갈 수 있는 상한에 맞췄다.
      maxTokens: 16000,
      // effort: Sonnet 5 medium ≈ Sonnet 4.6 high. 지정 안 하면 기본 high라
      // 불필요하게 느리고 비싸진다. low는 쓰지 말 것 — 낮은 effort에서는 지시를
      // 곧이곧대로 따라 §2의 후보 생성 과정을 건너뛴다.
      effort: "medium",
      outputSchema: generateQuizOutputSchema(includeShort),
    },
    Math.min(MAIN_TIMEOUT_MS, deadlineAt - Date.now()),
  );
  const content = result.text;

  // 비용·지연 기준선. Sonnet 5는 thinking도 출력 토큰으로 과금되므로 output이
  // 입력보다 비용에 크게 기여한다($2 vs $10 per MTok, 2026-08-22 공식 문서 기준 —
  // "인트로 할인"이 아니라 표준가다). stop_reason이 max_tokens면 잘린 것이니
  // max_tokens를 올려야 한다.
  console.log(
    `[usage] ${label} ms=${Date.now() - startedAt} ` +
      `in=${result.usage?.input_tokens} out=${result.usage?.output_tokens} ` +
      `stop=${result.stopReason} blocks=${result.blockTypes?.join(",")}`
  );

  // 구조화된 출력(outputSchema)이 정상 동작하면 content는 이미 스키마를 따르는 JSON
  // 문자열이라 마크다운 스트립이 필요 없다. 혹시 실패하면(예: 모델이 스키마를 못 지킨
  // 예외적인 경우) 예전 마크다운 스트립 폴백으로 한 번 더 시도한다.
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (_parseError) {
    try {
      parsed = JSON.parse(stripMarkdownJsonFence(content));
    } catch {
      console.error("JSON parse error:", content.substring(0, 200));
      throw new Error("AI 응답을 JSON으로 변환할 수 없습니다. 다시 시도해주세요.");
    }
  }

  if (!parsed.problems || parsed.problems.length === 0) {
    throw new Error("생성된 문제가 없습니다");
  }

  // 필드 검증을 재정렬보다 먼저 한다 — 짝짓기의 p.word.trim()이 word 없는 항목에서 터진다.
  // 일부만 망가진 응답 때문에 전체를 버리지 않도록, 못 쓰는 항목만 걸러내고 계속 간다.
  const usableProblems: RawProblem[] = (parsed.problems as RawProblem[]).filter(isUsableProblem);
  const droppedCount = parsed.problems.length - usableProblems.length;
  if (droppedCount > 0) {
    console.warn(`Dropped ${droppedCount} malformed problem(s) missing word/answer/sentence`);
  }
  if (usableProblems.length === 0) {
    throw new Error("생성된 문제가 없습니다");
  }
  return usableProblems;
}

/** 단어 하나를 원래 문제와 같은 뜻으로 다시 만든다. 실패하면 null. */
async function regenerateOne(
  original: Problem,
  originalPos: PartOfSpeech | undefined,
  difficulty: string,
  languageName: string,
  avoidHints: string[],
  deadlineAt: number,
  fallbackHint: boolean,
): Promise<RegeneratedProblem | null> {
  const meaningOk = hasText(original.meaning) && !isKoreanMeaning(original.meaning);
  const parsed = await callShort(
    original.word,
    generateSimplePrompt([original.word], difficulty, languageName, false, avoidHints, {
      sentence: fillBlank(original.sentence, original.answer),
      translation: original.translation,
      meaning: meaningOk ? original.meaning! : "",
    }),
    generateQuizOutputSchema(false),
    deadlineAt,
  ) as { problems?: RawProblem[] } | null;
  if (!parsed) return null;
  const fixed = parsed.problems?.find(isUsableProblem);
  if (!fixed) {
    console.error(`[quality-check] regeneration returned no usable problem for "${original.word}"`);
    return null;
  }
  const pos = parsePartOfSpeech(fixed.part_of_speech) ?? originalPos;
  // 뜻은 원본이 정상이면 원본을 유지한다(매치업·short_sentence와 어긋나지 않게).
  const fixedMeaning = hasText(fixed.meaning) && !isKoreanMeaning(fixed.meaning) ? fixed.meaning : original.meaning;
  if (meaningOk && fixedMeaning !== original.meaning) {
    console.log(`[quality-check] "${original.word}": 재생성 뜻 "${fixedMeaning}" 대신 원본 뜻 "${original.meaning}" 유지`);
  }
  return {
    pos,
    // short_sentence/short_translation은 재생성하지 않으므로 원본이 그대로 남는다.
    problem: {
      ...original,
      answer: fixed.answer,
      sentence: restoreBlankLogged({ ...fixed, word: original.word }).sentence,
      hint: fallbackHint
        ? resolveFixedHint({ ...fixed, word: original.word }, original.hint, pos)
        : (fixed.hint ?? ""),
      translation: fixed.translation,
      meaning: meaningOk ? original.meaning : fixedMeaning,
    },
  };
}

/** 길이만 벗어난 문제의 sentence·translation만 고친다. 채택 조건에 어긋나면 null(원본 유지). */
async function fixLengthOnly(
  original: Problem,
  difficulty: string,
  languageName: string,
  range: [number, number],
  deadlineAt: number,
): Promise<Problem | null> {
  const parsed = await callShort(
    original.word,
    generateLengthFixPrompt(original, difficulty, languageName),
    LENGTH_FIX_SCHEMA,
    deadlineAt,
  ) as { sentence?: unknown; translation?: unknown } | null;
  if (!parsed || !hasText(parsed.sentence) || !hasText(parsed.translation)) return null;
  const fixed = { sentence: normalizeBlank(parsed.sentence.trim()), translation: parsed.translation };
  const reason = rejectLengthFix(original, fixed, range);
  console.log(
    `[length-fix] "${original.word}": "${original.sentence}"→"${fixed.sentence}" ${reason ? `거절(${reason})` : "채택"}`
  );
  return reason ? null : { ...original, ...fixed };
}

/** 빈칸을 정확히 하나로 맞춘다(restoreBlank). 복원했거나 못 했으면 로그를 남긴다. */
function restoreBlankLogged<T extends { word: string; answer: string; sentence: string }>(p: T): T {
  const restored = restoreBlank(p);
  if (!restored) {
    console.error(`[blank-check] "${p.word}": 빈칸을 복원할 수 없음 (answer "${p.answer}", sentence "${p.sentence}")`);
    return p;
  }
  if (restored.sentence !== p.sentence) {
    console.warn(`[blank-check] "${p.word}": 빈칸 복원 "${p.sentence}"→"${restored.sentence}"`);
  }
  return restored;
}

/** 결정적 보정(서술어를 sentence로 이동) + hint 정규화를 적용한 새 객체를 돌려준다. */
function repairAndNormalize(p: Problem, pos: PartOfSpeech | undefined): Problem {
  const issue = structureIssue(p, pos);
  const repaired = issue ? repairStructure(p, pos) : null;
  if (repaired) {
    // 완성 문장은 그대로라 번역문 자체는 맞지만, 대괄호가 옮겨진 서술어까지 감싸고 있거나
    // 다른 말을 감싸고 있을 수 있다.
    console.warn(
      `[structure-repair] "${p.word}" (${issue}): answer "${p.answer}"→"${repaired.answer}", ` +
        `hint "${p.hint}"→"${repaired.hint}", sentence "${p.sentence}"→"${repaired.sentence}" — ` +
        `번역 대괄호 확인 필요: "${p.translation}"`
    );
  }
  const base = repaired ?? p;
  return { ...base, hint: normalizeHint(base.word, base.answer, base.hint ?? "", pos) };
}

/**
 * 프롬프트 자기점검(§8)만으로는 길이·문법 필수·meaning 언어 준수가 들쭉날쭉했다 —
 * 길이는 실측 두 번에서 87%·33%로 흔들렸고(2026-08-21), 문법도 점검 추가 후에도 15문제 중
 * 2~3개꼴로 bare 종결어미가 나왔고(2026-08-22), meaning도 관용구 위주로 20개 중 6개가
 * 한국어로 새 나갔다(2026-08-22, §6-2 위반). 프롬프트 텍스트는 "선호"일 뿐 보장이 아니라서,
 * 걸리는 문제만 프로그램적으로 골라 고친다. AI 호출은 문제당 1회만 — 그래도 안 고쳐지면
 * 결정적 보정까지만 하고 로그를 남긴다.
 * - 길이만 벗어남: 문장만 늘리거나 줄인다(fixLengthOnly). 정답·힌트·뜻은 원본 그대로.
 * - 그 밖의 문제(빈칸·hint·meaning·구조·반복): 원래 문제와 같은 뜻으로 다시 만든다(regenerateOne).
 *
 * 순서: 빈칸 복원 → hint 정규화 → 1차(길이 외 문제 재생성 + 반복과 무관한 길이 수정, 병렬) →
 * 결정적 보정·정규화 → 2차(같은 hint 상한 초과: 1차 결과를 원본으로 되돌리거나, 아직 AI를 안 쓴
 * 문제를 교체) → 남은 길이 수정. 1차로 반복이 줄 수 있어 반복은 나중에 센다. deadlineAt을 넘지 않는다.
 */
async function fixLowQualityProblems(
  problems: Problem[],
  posById: Map<string, PartOfSpeech | undefined>,
  difficulty: string,
  languageName: string,
  options: { deadlineAt: number; checkRepeats: boolean },
): Promise<void> {
  const level = CEFR_LEVELS.includes(difficulty as CefrLevel) ? (difficulty as CefrLevel) : "A1";
  const targetRange = sentenceLengthRange(level);
  const checkRange = tolerantRange(targetRange); // 검사는 목표보다 1어절 느슨하다.
  const checkGrammar = level !== "A1"; // A1은 문법이 "필수"가 아니다(selfCheckSection과 동일 기준).

  const lengthDev = (p: Problem) =>
    lengthDeviation(countEojeol(fillBlank(p.sentence, p.answer)), checkRange);
  const isBare = (p: Problem) => checkGrammar && isBareEndingHint(p.hint);
  // 다시 만들지 않고 두기로 한 단독 종결어미 문제들(MAX_BARE_ENDINGS까지).
  const allowedBare = new Set<number>();
  const bareOk = (idx: number) => allowedBare.has(idx) || allowedBare.size < MAX_BARE_ENDINGS;
  const toCandidate = (p: Problem, pos: PartOfSpeech | undefined, allowBareEnding: boolean) => ({
    hint: p.hint,
    emptyHintOk: isAdverbItem(p.word, p.answer, pos),
    lengthDev: lengthDev(p),
    blankOk: blankCount(p.sentence) === 1,
    problems: Number(structureIssue(p, pos) !== null) +
      Number(hasDescriptiveLabel(p.hint) || (!allowBareEnding && isBare(p))) +
      Number(isKoreanMeaning(p.meaning ?? "")) + Number(!/\[[^\]]+\]/.test(p.translation ?? "")),
  });

  // 빈칸이 없으면 아래 길이·구조·반복 검사가 모두 엉뚱한 문장을 보므로 맨 먼저 복원한다.
  problems.forEach((p, idx) => {
    problems[idx] = restoreBlankLogged(p);
  });
  normalizeProblemHints(problems, posById);

  // ── 1차: 빈칸·길이·문법·meaning·구조 ──
  const cap = repeatHintCap(level, problems.length);
  // 다른 결함이 없는 단독 종결어미 문제는 앞에서부터 허용 개수까지 그대로 둔다(길이는 따로 고친다).
  problems.forEach((p, idx) => {
    const otherFlaw = blankCount(p.sentence) !== 1 || hasDescriptiveLabel(p.hint) ||
      isKoreanMeaning(p.meaning ?? "") || structureIssue(p, posById.get(p.id)) !== null;
    if (isBare(p) && !otherFlaw && allowedBare.size < MAX_BARE_ENDINGS) allowedBare.add(idx);
  });
  const flagged = problems
    .map((p, idx) => ({
      idx,
      blankBad: blankCount(p.sentence) !== 1,
      lengthBad: lengthDev(p) > 0,
      grammarBad: hasDescriptiveLabel(p.hint) || (isBare(p) && !allowedBare.has(idx)),
      meaningBad: isKoreanMeaning(p.meaning ?? ""),
      structureBad: structureIssue(p, posById.get(p.id)) !== null,
    }))
    .filter((f) => f.blankBad || f.lengthBad || f.grammarBad || f.meaningBad || f.structureBad);
  const isLengthOnly = (f: (typeof flagged)[number]) =>
    !f.blankBad && !f.grammarBad && !f.meaningBad && !f.structureBad;
  const toRegenerate = flagged.filter((f) => !isLengthOnly(f)).map((f) => f.idx);
  // 길이만 문제여도 같은 hint 상한을 넘긴 문제는 2차에서 새로 만들 수 있게 남겨 둔다.
  const initialExcess = new Set(options.checkRepeats ? findRepeatExcess(problems.map((p) => p.hint), cap) : []);
  const lengthOnly = flagged.filter((f) => isLengthOnly(f)).map((f) => f.idx);
  const lengthNow = lengthOnly.filter((idx) => !initialExcess.has(idx));
  const attempted = new Set([...toRegenerate, ...lengthNow]);
  // 1차에서 새로 만든 문제의 원본(보정·정규화한 것). 2차에서 되돌릴 때 쓴다.
  const replaced = new Map<number, RegeneratedProblem>();

  const fixLengths = (indices: number[]) =>
    Promise.all(indices.map(async (idx) => {
      const fixed = await fixLengthOnly(problems[idx], difficulty, languageName, targetRange, options.deadlineAt);
      if (fixed) problems[idx] = fixed;
    }));

  if (flagged.length > 0) {
    console.warn(
      `[quality-check] ${flagged.length}/${problems.length} problem(s) flagged ` +
        `(blank=${flagged.filter((f) => f.blankBad).length}, length=${flagged.filter((f) => f.lengthBad).length}, grammar=${flagged.filter((f) => f.grammarBad).length}, ` +
        `meaning=${flagged.filter((f) => f.meaningBad).length}, structure=${flagged.filter((f) => f.structureBad).length}) ` +
        `— regenerate ${toRegenerate.length}, length-fix ${lengthNow.length}`
    );

    // 다른 문제들이 이미 상한까지 쓴 hint는 피하게 한다. 함께 재생성되는 문제의 hint도 센다 —
    // 예전엔 빼고 세어서, 많은 문제를 병렬로 다시 만들면 서로 같은 조사로 몰렸다(run3 4회 이/가 3번).
    const startHints = problems.map((p) => p.hint);
    const avoidFor = (idx: number) => {
      if (!options.checkRepeats) return [];
      const others = startHints.filter((_, i) => i !== idx);
      const counts = countHints(others);
      return [...new Map(
        others.filter((h) => (counts.get(hintKey(h)) ?? 0) >= cap).map((h) => [hintKey(h), h]),
      ).values()];
    };

    await Promise.all([
      fixLengths(lengthNow),
      ...toRegenerate.map(async (idx) => {
        const original = problems[idx];
        const originalPos = posById.get(original.id);
        const regenerated = await regenerateOne(
          original, originalPos, difficulty, languageName, avoidFor(idx), options.deadlineAt, true,
        );
        if (!regenerated) return;
        const { pos } = regenerated;
        const fixed = repairAndNormalize(regenerated.problem, pos);
        const repairedOriginal = repairAndNormalize(original, originalPos);
        const better = isBetterRegeneration(
          toCandidate(original, originalPos, false), toCandidate(repairedOriginal, originalPos, false),
          toCandidate(fixed, pos, bareOk(idx)),
        );
        console.log(
          `[quality-check] "${original.word}": ${countEojeol(fillBlank(original.sentence, original.answer))}어절→` +
            `${countEojeol(fillBlank(fixed.sentence, fixed.answer))}어절, answer "${original.answer}"→"${fixed.answer}", ` +
            `hint "${original.hint}"→"${fixed.hint}" ${better ? "채택" : "원본 유지(나아지지 않음)"}`
        );
        if (!better) return;
        if (isBare(fixed)) allowedBare.add(idx);
        problems[idx] = fixed;
        posById.set(fixed.id, pos);
        replaced.set(idx, { problem: repairedOriginal, pos: originalPos });
      }),
    ]);
  }

  // ── 결정적 보정 + 정규화 ──
  problems.forEach((p, idx) => {
    const pos = posById.get(p.id);
    const result = repairAndNormalize(p, pos);
    problems[idx] = result;
    const remaining = structureIssue(result, pos);
    if (remaining) {
      const missing = isAdverbItem(result.word, result.answer, pos) && !result.answer.includes(result.word.trim());
      console.error(
        `[quality-check] 구조 문제 남음 "${result.word}" (${remaining}${missing ? ", answer에 단어가 없음" : ""}): ` +
          `answer "${result.answer}", hint "${result.hint}", sentence "${result.sentence}" — 선생님 확인 필요`
      );
    }
  });

  // ── 2차: 같은 hint 반복 ──
  if (options.checkRepeats) {
    await reduceRepeats();
  }
  // 2차를 위해 남겨 뒀지만 교체 대상이 안 된, 길이만 벗어난 문제.
  const lengthLater = lengthOnly.filter((idx) => !attempted.has(idx) && lengthDev(problems[idx]) > 0);
  lengthLater.forEach((idx) => attempted.add(idx));
  await fixLengths(lengthLater);

  async function reduceRepeats(): Promise<void> {
    const hints = () => problems.map((p) => p.hint);

    // 먼저 AI 없이: 1차에서 새로 만들어 상한을 넘긴 문제는 원본이 멀쩡하면 되돌린다(뒤의 것부터).
    // 단독 종결어미(-았/었어요)는 문제 자체는 성립하므로, 멀쩡한 다른 문제까지 새로 만드는 것보다 낫다.
    for (const idx of [...replaced.keys()].sort((a, b) => b - a)) {
      const { problem: before, pos } = replaced.get(idx)!;
      const current = problems[idx];
      const reason = rejectRepeatReplacement(
        hints(), idx, cap, toCandidate(current, posById.get(current.id), true), toCandidate(before, pos, true),
      );
      if (reason) continue;
      console.log(`[repeat-check] "${current.word}": hint "${current.hint}"→원본 "${before.hint}"로 되돌림`);
      problems[idx] = before;
      posById.set(before.id, pos);
    }

    const targets = findRepeatExcess(hints(), cap, attempted);
    targets.forEach((idx) => attempted.add(idx));
    const repeatDeadline = Math.min(options.deadlineAt, Date.now() + REPEAT_BUDGET_MS);
    if (targets.length > 0) {
      console.warn(
        `[repeat-check] 같은 hint ${cap}번 초과 — ${targets.map((i) => `"${problems[i].word}"(${problems[i].hint})`).join(", ")} 교체 시도`
      );
    }

    for (let start = 0; start < targets.length; start += REPEAT_WAVE_SIZE) {
      if (repeatDeadline - Date.now() < MIN_CALL_MS) {
        console.warn(`[repeat-check] 시간 한도 — 남은 ${targets.length - start}개는 원본 유지`);
        break;
      }
      // 앞 묶음의 채택 결과까지 반영된 목록을 피하게 한다.
      const usedHints = [...countHints(hints()).entries()].sort((a, b) => b[1] - a[1]);
      const avoid = usedHints.map(([key]) => problems.find((p) => hintKey(p.hint) === key)!.hint);
      const wave = targets.slice(start, start + REPEAT_WAVE_SIZE);
      const results = await Promise.all(
        wave.map((idx) =>
          regenerateOne(
            problems[idx], posById.get(problems[idx].id), difficulty, languageName, avoid, repeatDeadline, false,
          )
        ),
      );
      // 채택은 하나씩 — 같은 묶음의 결과끼리 같은 문법으로 몰려도 상한에서 걸러진다.
      results.forEach((regenerated, k) => {
        if (!regenerated) return;
        const idx = wave[k];
        const original = problems[idx];
        const candidate = repairAndNormalize(regenerated.problem, regenerated.pos);
        const reason = rejectRepeatReplacement(
          hints(), idx, cap,
          toCandidate(original, posById.get(original.id), bareOk(idx)),
          toCandidate(candidate, regenerated.pos, bareOk(idx)),
        );
        console.log(
          `[repeat-check] "${original.word}": hint "${original.hint}"→"${candidate.hint}" ${reason ? `거절(${reason})` : "채택"}`
        );
        if (reason) return;
        problems[idx] = candidate;
        posById.set(candidate.id, regenerated.pos);
      });
    }

    const leftover = findRepeatExcess(hints(), cap);
    if (leftover.length > 0) {
      console.warn(
        `[repeat-check] 남은 초과 hint: ${leftover.map((i) => `"${problems[i].word}"(${problems[i].hint})`).join(", ")}`
      );
    }
  }
}

serve(async (req) => {
  console.log("Request received:", req.method, req.url); // Log every request
  const requestStartedAt = Date.now();

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    // Verify authentication
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: '인증이 필요합니다.' }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } }
    });

    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      console.error('Auth error:', authError);
      return new Response(
        JSON.stringify({ error: '인증에 실패했습니다.' }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Verify user has teacher or admin role
    const { data: profileData, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('user_id', user.id)
      .single();

    if (profileError || !profileData) {
      console.error('Profile fetch error:', profileError);
      return new Response(
        JSON.stringify({ error: '프로필 정보를 가져올 수 없습니다.' }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (profileData.role !== 'teacher' && profileData.role !== 'admin') {
      return new Response(
        JSON.stringify({ error: '퀴즈 생성 권한이 없습니다. 선생님 또는 관리자만 가능합니다.' }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 본문을 먼저 읽는다 — 아래 한도 사전 체크가 purpose를 봐야 하는데
    // req.json()은 한 번만 부를 수 있어서 파싱을 위로 옮겼다.
    const {
      mode = "words",
      promptText = "",
      problemCount = null,
      words: rawWords,
      difficulty,
      translationLanguage,
      wordsPerSet: _wordsPerSet,
      regenerateSingle,
      sentenceMakingEnabled = false,
      recordingEnabled = false,
      recordingMode: _recordingMode = "read",
      recordingModes: _recordingModes = [],
      skipFillBlank = false,
      matchupEnabled = false,
      typeAnswerEnabled = false,
      wordMagnetEnabled = false,
      purpose = "create",
    }: QuizRequest = await req.json();

    // mode가 없으면 "words" — 기존 호출부는 이 값을 안 보낸다.
    const isPromptMode = mode === "prompt";

    // 프롬프트 모드는 words를 안 보낸다. 아래 로직이 전부 배열을 전제로 하므로 빈 배열로 정규화한다.
    const words: string[] = Array.isArray(rawWords) ? rawWords : [];

    if (isPromptMode && !promptText.trim()) {
      return new Response(
        JSON.stringify({ error: "프롬프트 내용이 비어 있습니다." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 퀴즈 생성 한도 사전 체크.
    //
    // 진짜 관문은 quizzes BEFORE INSERT 트리거(enforce_quiz_quota)다. 이 함수는 INSERT를 하지 않고
    // 문제만 만들기 때문에(저장은 QuizPreview에서) 사전 체크가 없으면 AI 토큰을 다 태운 뒤
    // 저장 단계에서야 막힌다. 그걸 막으려고 여기서 한 번 미리 본다.
    //
    // 새 퀴즈를 만드는 호출(purpose === 'create')만 검사한다. 재생성은 이미 저장된 퀴즈의 문제를
    // 갈아끼울 뿐이라 INSERT가 없고 한도를 쓰지 않는다. 여기서 같이 막으면 한도에 도달한 선생님이
    // 이미 만든 퀴즈의 문제 하나를 고치는 것조차 못 한다. 통과시켜도 트리거가 관문이라 한도는 안 샌다.
    // purpose가 없으면 'create'로 본다: 이 함수가 프론트보다 먼저 배포되면 옛 프론트는 플래그를
    // 안 보내는데, 그때 'regenerate'로 기울면 진짜 생성 경로의 사전 체크가 통째로 사라진다.
    // 'create'로 기울면 최악이 지금과 똑같은 동작(재생성도 막힘)이라 이쪽이 안전하다.
    //
    // admin 면제·플랜별 한도·기간 경계 계산은 전부 RPC 안에 있다(카운트 로직을 두 벌 만들지 않는다).
    // 이 클라이언트는 service_role이 아니라 anon 키 + 사용자 Authorization 헤더라서
    // auth.uid()가 호출한 선생님 본인이고, RPC의 소유권 가드를 그대로 통과한다.
    if (purpose === "create") {
      const { data: quotaData, error: quotaError } = await supabase.rpc("quiz_quota_status", {
        _teacher_id: user.id,
      });
      const quota = quotaData as QuotaStatus | null;

      // fail-closed. 예전 코드는 카운트 조회가 실패하면 그냥 통과시켰는데(fail-open),
      // 트리거가 fail-closed라 어차피 저장에서 막힌다 — AI 토큰만 버리는 셈이었다.
      if (quotaError || !quota) {
        console.error("Quota check error:", quotaError);
        return new Response(
          JSON.stringify({ error: QUOTA_UNKNOWN_MESSAGE }),
          { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (!quota.allowed) {
        // quiz_limit이 없는데 allowed=false면 한도를 알 수 없어서 막힌 것이다
        // (프로필 없음 / plan_limits에 행 없음). 사용자 잘못이 아니라 설정 문제라
        // 트리거와 마찬가지로 한도 소진과 다른 문장을 쓴다.
        if (quota.quiz_limit === null || quota.quiz_limit === undefined) {
          return new Response(
            JSON.stringify({ error: QUOTA_UNKNOWN_MESSAGE }),
            { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        return new Response(
          JSON.stringify({ error: quotaExceededMessage(quota.quiz_limit, quota.period) }),
          { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    console.log(`User ${user.id} (${profileData.role}) generating quiz (purpose=${purpose})`);

    const languageName = LANGUAGE_NAMES[translationLanguage] || "영어";

    // B1 이상이면 말하기 연습/문장 순서 맞추기용 짧은 문장(short_sentence)을 함께 생성.
    const isB1Plus = ["B1", "B2", "C1", "C2"].includes(difficulty);
    // 상세(일괄) 생성은 recording/word_magnet 중 하나라도 켜졌을 때만 short_sentence 지시.
    const includeShortDetailed = isB1Plus && (recordingEnabled || wordMagnetEnabled);

    // 빈칸 채우기 문제 배열 초기화
    let problems: Problem[] = [];
    // 단어 뜻의 출처. 빈칸이 없어 제외된 문제의 뜻까지 포함한다.
    let meaningSource: Problem[] = [];
    // 끝내 만들지 못한 입력 단어(뜻이 없어 매치업·답 입력 등에도 낼 수 없다).
    let missingWords: string[] = [];

    // skipFillBlank가 false일 때만 빈칸 채우기 생성
    if (!skipFillBlank) {
      console.log(
        isPromptMode
          ? `Generating quiz using Claude in prompt mode (problemCount=${problemCount ?? "auto"}) at ${difficulty} level`
          : `Generating quiz using Claude for ${words.length} words at ${difficulty} level`
      );

      const deadlineAt = requestStartedAt + REQUEST_BUDGET_MS;
      const usageLabel = (count: number, batch = "") =>
        `mode=${isPromptMode ? "prompt" : "words"} difficulty=${difficulty} words=${count}${batch}`;

      let validProblems: RawProblem[];
      let skipAiChecks = false;
      try {
        if (isPromptMode) {
          // 프롬프트 모드는 기준이 될 입력 단어 배열이 없다. AI가 준 순서를 그대로 쓴다.
          validProblems = await callMain(
            generatePromptModePrompt(promptText, problemCount, difficulty, languageName, includeShortDetailed),
            includeShortDetailed, deadlineAt, usageLabel(words.length),
          );
        } else if (regenerateSingle) {
          // 한 문제 재생성은 가벼운 프롬프트를 쓴다. short_sentence 유무는 프롬프트와 스키마가 같아야 한다.
          validProblems = matchProblems(
            words,
            await callMain(
              generateSimplePrompt(words, difficulty, languageName, isB1Plus), isB1Plus, deadlineAt, usageLabel(words.length),
            ),
          ).filter((p): p is RawProblem => p !== null);
        } else {
          const batchCount = splitWords(words).length;
          const batchDeadlineAt = batchCount > 1 ? requestStartedAt + BATCH_DEADLINE_MS : deadlineAt;
          const result = await generateInBatches<RawProblem>(words, {
            callBatch: (chunk, otherWords, index) =>
              callMain(
                generateDetailedPrompt(
                  chunk, difficulty, languageName, includeShortDetailed,
                  otherWords.length > 0 ? { total: words.length, otherWords } : undefined,
                ),
                includeShortDetailed, batchDeadlineAt, usageLabel(chunk.length, ` batch=${index + 1}/${batchCount}`),
              ),
            fillWord: async (word, made) => {
              const counts = countHints(made.map((p) => p.hint ?? ""));
              const cap = repeatHintCap(difficulty, words.length);
              const avoid = made.map((p) => p.hint ?? "").filter((h) => (counts.get(hintKey(h)) ?? 0) >= cap);
              const parsed = await callJson(
                word,
                generateSimplePrompt([word], difficulty, languageName, includeShortDetailed, [...new Set(avoid)]),
                generateQuizOutputSchema(includeShortDetailed),
                requestStartedAt + FILL_DEADLINE_MS,
              ) as { problems?: RawProblem[] } | null;
              return parsed?.problems?.find(isUsableProblem) ?? null;
            },
            isFatal: isFatalClaudeError,
            isRateLimit: isRateLimitError,
          });
          validProblems = result.problems;
          missingWords = result.missing;
          // 잔액 부족 등으로 더 불러도 소용없으면 품질 검사도 AI 없이(결정적 보정만) 한다.
          skipAiChecks = result.fatal;
        }
      } catch (error) {
        if (isRateLimitError(error)) {
          return new Response(
            JSON.stringify({ error: (error as ClaudeApiError).message }),
            { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        throw error;
      }

      // part_of_speech는 여기서 일부러 옮기지 않는다 — 클라이언트가 문제 객체를 통째로
      // 퀴즈에 저장하므로(QuizPreview) 응답에 실리면 DB까지 들어간다. 아래 posById로만 쓴다.
      problems = validProblems.map((p, index) => ({
        id: `problem-${Date.now()}-${index}`,
        word: p.word,
        answer: p.answer,
        sentence: p.sentence,
        hint: p.hint || "",
        translation: p.translation,
        meaning: p.meaning || "",
        // B1+ 짧은 문장(모델이 안 준 경우 undefined 유지 → 클라이언트가 폴백)
        short_sentence: p.short_sentence,
        short_translation: p.short_translation,
      }));

      const posById = new Map<string, PartOfSpeech | undefined>(
        problems.map((p, i) => [p.id, parsePartOfSpeech(validProblems[i].part_of_speech)]),
      );
      await fixLowQualityProblems(problems, posById, difficulty, languageName, {
        deadlineAt: skipAiChecks ? 0 : deadlineAt,
        checkRepeats: !regenerateSingle,
      });

      // 끝까지 빈칸이 없는 문제는 정답이 문장에 그대로 보이거나 답할 자리가 없어 학생에게 낼 수
      // 없다. 빈칸 문제에서만 빼고, 단어 뜻은 meaningByWord에 남겨 매치업·답 입력 등은 유지한다.
      meaningSource = problems;
      problems = problems.filter((p) => blankCount(p.sentence) === 1);
      if (problems.length < meaningSource.length) {
        const dropped = meaningSource.filter((p) => blankCount(p.sentence) !== 1).map((p) => p.word);
        console.error(`[blank-check] 빈칸이 없는 문제 ${dropped.length}개 제외: ${dropped.join(", ")}`);
      }
      // 한 문제 재생성에서 빈 배열을 주면 클라이언트가 problems[0]에서 깨진다 — 오류로 알린다.
      if (problems.length === 0) {
        throw new Error("빈칸이 있는 문제를 만들지 못했어요. 다시 시도해 주세요.");
      }

      console.log(`Successfully generated ${problems.length} fill-blank problems`);
    } else {
      console.log(`Skipping fill-blank generation (skipFillBlank=true)`);
    }

    // 응답 객체 초기화
    const responseData: {
      problems: Problem[];
      sentenceMakingProblems?: SentenceMakingProblem[];
      recordingProblems?: RecordingProblem[];
      matchupProblems?: MatchupProblem[];
      typeAnswerProblems?: TypeAnswerProblem[];
    } = { problems };

    // 단어별 뜻 맵 (빈칸 생성 결과에서 추출) — 문장 만들기/매치업 뜻 칸에 재사용
    const meaningByWord = new Map<string, string>(
      meaningSource.map((p) => [p.word.trim(), p.meaning || ""])
    );

    // 파생 유형(문장 만들기·매치업·답 입력)이 돌릴 단어 목록.
    // 프롬프트 모드는 입력 단어 배열이 없다(선생님 글을 파싱하지 않는다).
    // 그래서 AI가 실제로 뽑아낸 단어, 즉 빈칸 문제의 word를 단어 목록으로 쓴다.
    // words 모드는 지금까지처럼 입력 순서 그대로.
    const leftOut = [...missingWords];
    const derivedWords = isPromptMode
      ? meaningSource.map((p) => p.word)
      : words.filter((word) => {
        // 같은 단어를 두 번 입력했으면 빠진 횟수만큼만 뺀다.
        const at = leftOut.indexOf(word);
        if (at !== -1) leftOut.splice(at, 1);
        return at === -1;
      });

    // 문장 만들기 퀴즈 생성 (AI 호출 불필요 - 단어 목록만 반환)
    if (sentenceMakingEnabled && !regenerateSingle) {
      console.log(`Creating sentence making problems for ${derivedWords.length} words`);
      // 단어 목록으로 문제 생성 (AI 채점은 학생이 제출할 때 진행)
      // word_meaning은 빈칸 생성에서 나온 단어 뜻으로 자동 채움 (선생님이 미리보기에서 수정 가능)
      const smProblems: SentenceMakingProblem[] = derivedWords.map((word, index) => ({
        problem_id: `sm-${Date.now()}-${index}`,
        word: word,
        word_meaning: meaningByWord.get(word.trim()) || "",
        model_answer: "", // 더 이상 사용 안 함 - AI가 실시간 채점
      }));
      responseData.sentenceMakingProblems = smProblems;
      console.log(`Created ${smProblems.length} sentence making problems`);
    }

    // 매치업 퀴즈 생성 (단어 ↔ 뜻) — 빈칸 생성 결과의 단어/뜻을 재사용
    if (matchupEnabled && !regenerateSingle) {
      console.log(`Creating matchup problems for ${derivedWords.length} words`);
      const muProblems: MatchupProblem[] = derivedWords.map((word, index) => ({
        problem_id: `mu-${Date.now()}-${index}`,
        korean_text: word,
        meaning_text: meaningByWord.get(word.trim()) || "",
      }));
      responseData.matchupProblems = muProblems;
      console.log(`Created ${muProblems.length} matchup problems`);
    }

    // 답 입력 퀴즈 생성 (뜻 → 한국어 단어) — 빈칸 생성 결과의 단어/뜻 재사용
    if (typeAnswerEnabled && !regenerateSingle) {
      console.log(`Creating type-answer problems for ${derivedWords.length} words`);
      const taProblems: TypeAnswerProblem[] = derivedWords.map((word, index) => ({
        problem_id: `ta-${Date.now()}-${index}`,
        prompt: meaningByWord.get(word.trim()) || "",
        answer: word,
      }));
      responseData.typeAnswerProblems = taProblems;
      console.log(`Created ${taProblems.length} type-answer problems`);
    }

    // 녹음 퀴즈 생성 - QuizPreview에서 빈칸 채우기 문장을 기반으로 생성
    if (recordingEnabled && !regenerateSingle) {
      // 빈 배열 반환 - QuizPreview에서 빈칸 채우기 문장을 기반으로 녹음 문장 생성
      responseData.recordingProblems = [];
      console.log("Recording problems will be generated in QuizPreview from fill-blank sentences");
    }

    // 이전 AI 기반 녹음 문제 생성 로직 (주석 처리)
    // if (recordingEnabled && !regenerateSingle) {
    //   console.log(`Generating recording problems for ${words.length} words`);
    //   try {
    //     const finalModes = recordingModes.length > 0
    //       ? recordingModes
    //       : words.map((_, idx) => ({ wordIndex: idx, mode: recordingMode as "read" | "listen" }));
    //
    //     const recPrompt = generateRecordingPrompt(words, difficulty, languageName, finalModes);
    //     const recContent = await callAI(recPrompt, apiProvider);
    //     const recParsed = parseAIResponse(recContent);
    //
    //     if (recParsed.recording_problems && recParsed.recording_problems.length > 0) {
    //       const recProblems: RecordingProblem[] = recParsed.recording_problems.map(
    //         (p: { word: string; sentence: string; mode: string; translation: string }, index: number) => ({
    //           problem_id: `rec-${Date.now()}-${index}`,
    //           sentence: p.sentence,
    //           mode: (p.mode === "listen" ? "listen" : "read") as "read" | "listen",
    //           translation: p.translation || "",
    //         })
    //       );
    //       responseData.recordingProblems = recProblems;
    //       console.log(`Successfully generated ${recProblems.length} recording problems`);
    //     }
    //   } catch (recError) {
    //     console.error("Error generating recording problems:", recError);
    //     // 녹음 생성 실패해도 기본 퀴즈는 반환
    //   }
    // }

    return new Response(
      JSON.stringify(responseData),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Error in generate-quiz function:", error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
