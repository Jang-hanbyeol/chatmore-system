/**
 * 순천대 학생지원 가공 데이터셋(1-2_RAG구조화데이터.jsonl)을
 * 「대학 정보 데이터」(InformationSource)로 적재한다.
 *
 * 실행: npx tsx scripts/import-scnu-dataset.ts [JSONL 경로] [--archive-demo]
 *  - 경로를 생략하면 data/scnu/1-2_RAG구조화데이터.jsonl
 *  - id 를 "scnu-<chunk_uid>" 로 고정해 upsert 하므로 여러 번 돌려도 중복되지 않는다.
 *  - 데이터셋에서 빠진(만료 등) 조각은 archived 로 돌린다(삭제하지 않음).
 *  - --archive-demo: 시드로 들어간 데모 예시 데이터(실제 공지 아님)를 archived 로 돌려
 *    챗봇이 실제 데이터만 검색하게 한다. 관리자 화면에서 다시 활성화할 수 있다.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "../lib/generated/prisma/client";
import { libsqlConfig } from "../lib/database/connection";
import { tokenize } from "../lib/ai/rag-service";

const here = path.dirname(fileURLToPath(import.meta.url));
const prisma = new PrismaClient({
  adapter: new PrismaLibSql(libsqlConfig(path.join(here, "..", "prisma"))),
});

type Chunk = {
  chunk_uid: string;
  domain: string;
  sub_category: string;
  status: string;
  title: string;
  content: string;
  summary: string | null;
  keywords: string[] | null;
  search_terms: string[] | null;
  target_user: string[] | null;
  application_start: string | null;
  application_end: string | null;
  event_start: string | null;
  event_end: string | null;
  published_at: string | null;
  updated_at: string | null;
  department: string | null;
  official_contact: string | null;
  source_url: string | null;
  as_of: string;
};

/** 데이터셋 중분류 → 시스템 카테고리(시드의 12개 카테고리) */
function toCategory(c: Chunk): string {
  switch (c.domain) {
    case "학사":
      return "학사정보";
    case "장학":
      return "장학금";
    case "비교과":
      return ["창업", "취업·진로", "현장실습"].includes(c.sub_category)
        ? "취업·창업"
        : "비교과 프로그램";
    case "생활정보":
      return (
        {
          "생활관(기숙사)": "기숙사",
          도서관: "도서관",
          식당: "학생식당",
          "교통·주차": "통학버스",
        } as Record<string, string>
      )[c.sub_category] ?? "교내 시설";
    default: // 대학일반
      return c.sub_category === "단과대학·대학원" ? "대학원" : "행정부서";
  }
}

const day = (s: string | null) =>
  s && /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T09:00:00+09:00`) : null;

function firstSentence(text: string): string {
  const m = text.match(/^(.{20,160}?[.다요])(\s|$)/);
  return (m ? m[1] : text.slice(0, 120)).trim();
}

/** 관리자 화면 검증(keywords 최대 300자)을 넘지 않도록 쉼표 단위로 자른다 */
function joinKeywords(words: string[], max = 300): string {
  let out = "";
  for (const w of [...new Set(words.map((x) => x.replace(/,/g, " ").trim()).filter(Boolean))]) {
    const next = out ? `${out},${w}` : w;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

function toRecord(c: Chunk, qaTerms: string[] = []) {
  // 원래 키워드 → 동의어 → 이 조각을 근거로 쓰는 Q&A 질문의 낱말 순으로 넣는다
  const keywords = joinKeywords([
    c.sub_category,
    ...(c.keywords ?? []),
    ...(c.search_terms ?? []),
    ...qaTerms,
  ]);
  const content = c.official_contact
    ? `${c.content}\n문의: ${c.official_contact}`
    : c.content;
  return {
    title: c.title,
    category: toCategory(c),
    summary: c.summary?.trim() || firstSentence(c.content),
    content,
    department: c.department?.trim() || "국립순천대학교",
    targetUsers: (c.target_user ?? ["전체"]).join(","),
    keywords,
    sourceUrl: c.source_url,
    startAt: day(c.application_start ?? c.event_start),
    endAt: day(c.application_end ?? c.event_end),
    publishedAt: day(c.published_at ?? c.updated_at) ?? day(c.as_of)!,
    dataCheckedAt: day(c.as_of)!,
    dataStatus: c.status === "유효" ? "active" : "needs_review",
    isAiSearchable: true,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const file =
    args.find((a) => !a.startsWith("--")) ??
    path.join(here, "..", "data", "scnu", "1-2_RAG구조화데이터.jsonl");
  const readJsonl = (p: string) =>
    fs.readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const chunks: Chunk[] = readJsonl(file);

  // Q&A(1-3_QA데이터.jsonl)가 같은 폴더나 data/scnu 에 있으면 질문 낱말을 검색 키워드로 쓴다
  const qaFile = [
    path.join(path.dirname(file), "1-3_QA데이터.jsonl"),
    path.join(here, "..", "data", "scnu", "1-3_QA데이터.jsonl"),
  ].find((p) => fs.existsSync(p));
  const qaTerms: Record<string, string[]> = {};
  if (qaFile) {
    for (const q of readJsonl(qaFile) as { chunk_uids: string[]; question: string; paraphrases: string[] }[]) {
      const words = [q.question, ...q.paraphrases].flatMap((t) => tokenize(t));
      for (const u of q.chunk_uids) (qaTerms[u] ??= []).push(...words);
    }
  }

  let created = 0;
  let updated = 0;
  const ids = new Set<string>();
  for (const c of chunks) {
    const id = `scnu-${c.chunk_uid}`;
    ids.add(id);
    const data = toRecord(c, qaTerms[c.chunk_uid]);
    const before = await prisma.informationSource.findUnique({ where: { id }, select: { id: true } });
    await prisma.informationSource.upsert({ where: { id }, create: { id, ...data }, update: data });
    before ? updated++ : created++;
  }

  // 이전 적재분 중 이번 데이터셋에 없는 조각(만료로 빠진 것 등)은 보관 처리
  const stale = await prisma.informationSource.updateMany({
    where: { id: { startsWith: "scnu-", notIn: [...ids] }, dataStatus: { not: "archived" } },
    data: { dataStatus: "archived" },
  });

  let demoArchived = 0;
  if (args.includes("--archive-demo")) {
    const r = await prisma.informationSource.updateMany({
      where: { NOT: { id: { startsWith: "scnu-" } }, dataStatus: { not: "archived" } },
      data: { dataStatus: "archived" },
    });
    demoArchived = r.count;
  }

  const byCat = await prisma.informationSource.groupBy({
    by: ["category"],
    where: { id: { startsWith: "scnu-" }, dataStatus: { in: ["active", "needs_review"] } },
    _count: true,
  });
  console.log(
    JSON.stringify(
      {
        파일: file,
        QA_키워드: qaFile ?? "없음",
        조각: chunks.length,
        새로_추가: created,
        갱신: updated,
        보관_처리_이전적재분: stale.count,
        보관_처리_데모데이터: demoArchived,
        카테고리별: Object.fromEntries(byCat.map((g) => [g.category, g._count])),
      },
      null,
      1
    )
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
