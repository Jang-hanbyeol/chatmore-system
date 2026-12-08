import { db } from "@/lib/database/db";

/**
 * RAG 검색 서비스 (데모 구현).
 *
 * 실제 서비스에서는 벡터 데이터베이스의 의미 기반 검색으로 교체됩니다.
 * 데모 단계에서는 관리자에 등록된 InformationSource(대학 정보 데이터)를
 * 키워드 스코어링으로 검색해 동일한 데이터 흐름(검색 → 답변 → 출처)을
 * 재현합니다. AI 검색 포함(isAiSearchable)과 데이터 상태(active)를
 * 존중하므로 관리자 데이터 관리가 챗봇 응답에 실제로 반영됩니다.
 */

export type RankedSource = Awaited<
  ReturnType<typeof db.informationSource.findMany>
>[number] & { score: number };

const STOPWORDS = ["알려줘", "알려줘요", "찾아줘", "어떻게", "뭐야", "있어", "해줘", "해야", "인가요", "될까", "언제", "좀", "방법", "관련", "정보", "대해", "대한", "이번", "지금"];

/** 어절 끝 조사·어미를 떼어 낸다("날짜가"→"날짜", "도서관에서"→"도서관"). 두 글자 미만이 되면 그대로 둔다. */
const JOSA = /(으로|에서|에게|까지|부터|이랑|하고|이나|이에요|예요|인가요|은|는|이|가|을|를|에|의|도|와|과|랑|로|요)$/;
export function normalizeToken(t: string): string {
  const s = t.replace(JOSA, "");
  return s.length >= 2 ? s : t;
}

export function tokenize(query: string): string[] {
  const tokens = query
    .replace(/[?.!,]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.includes(t))
    .map(normalizeToken)
    .filter((t) => !STOPWORDS.includes(t));
  return [...new Set(tokens)].slice(0, 8);
}

export async function searchSources(
  query: string,
  limit = 3
): Promise<RankedSource[]> {
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  const candidates = await db.informationSource.findMany({
    where: {
      isAiSearchable: true,
      dataStatus: "active",
      OR: tokens.flatMap((t) => [
        { title: { contains: t } },
        { keywords: { contains: t } },
        { summary: { contains: t } },
        { content: { contains: t } },
      ]),
    },
    // 후보를 앞에서 몇 건만 자르면 관련도와 무관하게 잘려 나가므로 넉넉히 받아 점수로 정렬한다
    take: 1000,
  });

  const scored = candidates
    .map((s) => {
      let score = 0;
      for (const t of tokens) {
        if (s.title.includes(t)) score += 5;
        if (s.keywords.includes(t)) score += 4;
        if (s.summary.includes(t)) score += 2;
        if (s.content.includes(t)) score += 1;
      }
      return { ...s, score };
    })
    .filter((s) => s.score >= 2) // 본문 단독 1점 매치는 노이즈로 제외
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, limit);
}
