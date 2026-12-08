import { db } from "@/lib/database/db";

/**
 * RAG 검색 서비스 (데모 구현).
 *
 * 실제 서비스에서는 벡터 데이터베이스의 의미 기반 검색으로 교체됩니다.
 * 데모 단계에서는 관리자에 등록된 InformationSource(대학 정보 데이터)를
 * 키워드 스코어링(낱말 희소도·필드 가중치·질문 덮는 정도)으로 검색해 동일한 데이터 흐름(검색 → 답변 → 출처)을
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

type Source = Awaited<ReturnType<typeof db.informationSource.findMany>>[number];

/** 검색 대상 전체(활성·AI 검색 포함)를 잠깐 캐시한다. 수백 건 규모라 매 질문마다 전부 점수를 매겨도 가볍다. */
const CACHE_MS = 30_000;
let cache: { at: number; rows: Source[] } | null = null;

async function loadSearchable(): Promise<Source[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const rows = await db.informationSource.findMany({
    where: { isAiSearchable: true, dataStatus: "active" },
  });
  cache = { at: Date.now(), rows };
  return rows;
}

/** 관리자 화면에서 데이터를 바꾼 직후처럼 캐시를 바로 비워야 할 때 쓴다. */
export function clearSearchCache() {
  cache = null;
}

/** 공백을 뺀 문자열의 글자 2-gram(복합어 "기숙사비"와 "생활관비·기숙사"처럼 띄어쓰기가 다른 경우를 잇는다). */
function bigrams(s: string): Set<string> {
  const t = s.replace(/\s+/g, "");
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

// 필드 가중치: 제목·키워드에 나온 낱말이 본문에만 나온 낱말보다 훨씬 강한 근거다
const W_TITLE = 3;
const W_KEYWORDS = 2;
const W_SUMMARY = 1;
const W_CONTENT = 0.7;

/**
 * 점수 = Σ(낱말의 희소도 × 필드 가중치) × 질문 낱말을 얼마나 덮는지 + 제목 글자쌍 보너스.
 * - 희소도(IDF): '신청'·'기간'처럼 어디에나 있는 말보다 '교환학생'·'기숙사'처럼 드문 말이 순위를 정하게 한다.
 * - 덮는 정도: 질문 낱말을 더 많이 담은 자료를 앞에 둔다.
 * - 본문에만 나온 자료는 후보에서 뺀다(관련 없는 질문에 억지 답을 내지 않도록).
 */
export async function searchSources(
  query: string,
  limit = 3
): Promise<RankedSource[]> {
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  const rows = await loadSearchable();
  const n = rows.length;
  if (n === 0) return [];

  const idf = new Map<string, number>();
  for (const t of tokens) {
    let df = 0;
    for (const s of rows) {
      if (s.title.includes(t) || s.keywords.includes(t) || s.summary.includes(t) || s.content.includes(t)) df++;
    }
    idf.set(t, df === 0 ? 0 : Math.log((n + 1) / (df + 0.5)));
  }
  const idfSum = [...idf.values()].reduce((a, b) => a + b, 0) || 1;
  const qBigrams = bigrams(tokens.join(""));

  const scored: RankedSource[] = [];
  for (const s of rows) {
    let raw = 0;
    let strong = false; // 제목·키워드·요약 중 한 곳이라도 맞았는가
    let coveredIdf = 0;
    for (const t of tokens) {
      const w = idf.get(t) ?? 0;
      if (w === 0) continue;
      let f = 0;
      if (s.title.includes(t)) f += W_TITLE;
      if (s.keywords.includes(t)) f += W_KEYWORDS;
      if (s.summary.includes(t)) f += W_SUMMARY;
      if (s.content.includes(t)) f += W_CONTENT;
      if (f > W_CONTENT) strong = true;
      if (f > 0) coveredIdf += w;
      raw += w * f;
    }
    if (!strong) continue;

    let bonus = 0;
    if (qBigrams.size > 0) {
      const tb = bigrams(s.title);
      let hit = 0;
      for (const g of qBigrams) if (tb.has(g)) hit++;
      bonus = (hit / qBigrams.size) * 2;
    }

    const coverage = coveredIdf / idfSum;
    const score = raw * (0.4 + 0.6 * coverage) + bonus;
    scored.push({ ...s, score: Math.round(score * 10) / 10 });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
