import data from "../upstream/data.json";
import { count, sortBy, sum } from "./python";
import { type NameMapping, redactText } from "./summary";

const DOCS_BUDGET = 6000;
const HISTORY_TURNS = 6;
const STOPWORDS = new Set(data.stopwords);
/** Always sent: without the token table a model invents query tokens. */
const QUERY_REFERENCE = "Filtering › Token reference";

const SEVERITIES = ["high", "medium", "low"];
const CATEGORIES = ["requests/limits", "resilience", "scheduling", "node health", "cost"];

export interface Section {
  page: string;
  heading: string;
  text: string;
}

export interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Recommendation {
  title: string;
  severity: string;
  category: string;
  rationale: string;
  affected: { kind: string; namespace: string; name: string }[];
  suggestedChange: string;
}

export const RECOMMENDATIONS_FORMAT = {
  type: "json_schema",
  json_schema: { name: "recommendations", strict: true, schema: data.responseSchema },
};

const labelOf = ({ page, heading }: Section) => (heading ? `${page} › ${heading}` : page);

/** The exact messages sent for a summary, as the consent dialog shows them. */
export function buildAdvisorMessages(payload: unknown): Message[] {
  return [
    { role: "system", content: data.systemPrompt },
    { role: "user", content: `Cluster summary:\n${JSON.stringify(payload)}` },
  ];
}

/** Validated recommendations, most severe first. */
export function parseRecommendations(text: string | null | undefined): Recommendation[] {
  const check = (condition: unknown, problem: string) => {
    if (!condition) {
      throw new Error(`The model returned malformed recommendations: ${problem}`);
    }
  };
  const checkStrings = (item: Record<string, unknown>, keys: string[], where: string) => {
    for (const key of keys) {
      check(typeof item[key] === "string", `${where} has no text \`${key}\``);
    }
  };
  const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  let answer: { recommendations?: unknown } | null = null;

  try {
    answer = JSON.parse(text ?? "");
  } catch (error) {
    check(false, (error as Error).message);
  }

  const recommendations = answer?.recommendations as Recommendation[];

  check(Array.isArray(recommendations), "no `recommendations` list");
  recommendations.forEach((r, i) => {
    const where = `recommendation ${i + 1}`;

    check(isObject(r), `${where} is not an object`);
    checkStrings({ ...r }, ["title", "rationale", "suggestedChange"], where);
    check(
      SEVERITIES.includes(r.severity),
      `${where} has severity ${JSON.stringify(r.severity)}, expected one of ${SEVERITIES.join(", ")}`,
    );
    check(
      CATEGORIES.includes(r.category),
      `${where} has category ${JSON.stringify(r.category)}, expected one of ${CATEGORIES.join(", ")}`,
    );
    check(Array.isArray(r.affected) && r.affected.every(isObject), `${where} has no \`affected\` list`);
    for (const affected of r.affected) {
      checkStrings({ ...affected }, ["kind", "namespace", "name"], `${where} affected object`);
    }
  });

  return sortBy(
    recommendations.map(({ title, severity, category, rationale, affected, suggestedChange }) => ({
      title,
      severity,
      category,
      rationale,
      affected,
      suggestedChange,
    })),
    (r) => [SEVERITIES.indexOf(r.severity)],
  );
}

/** Lowercase words without stopwords and without the `s` of a plural. */
function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9-]+/g) ?? [])
    .filter((w) => !STOPWORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** The sections that best match `query` by BM25, best first, within `budget` characters. */
export function searchDocs(query: string, budget = DOCS_BUDGET, docs: Section[] = data.docs): Section[] {
  const terms = new Set(wordsOf(query));
  const bags = docs.map((s) => count(wordsOf(s.text)));
  const heads = docs.map((s) => new Set(wordsOf(labelOf(s))));
  const lengths = bags.map((bag) => sum(bag.values()));
  const average = sum(lengths) / docs.length;
  const weights = [...terms].flatMap((term) => {
    const hits = docs.filter((_, i) => bags[i].has(term) || heads[i].has(term)).length;

    return hits ? [[term, Math.log(1 + (docs.length - hits + 0.5) / (hits + 0.5))] as const] : [];
  });
  const scored = docs.map((section, i) => {
    // k1=1.2, b=0.75. A word in the heading counts double.
    const norm = 1.2 * (0.25 + (0.75 * lengths[i]) / average);
    const score = sum(
      weights.map(([term, weight]) => {
        const n = bags[i].get(term) ?? 0;

        return weight * ((n * 2.2) / (n + norm) + (heads[i].has(term) ? 2 : 0));
      }),
    );

    return { section, score, i };
  });
  const limit = Math.floor(budget / 3);
  const hits: Section[] = [];
  let used = 0;

  for (const { section } of sortBy(
    scored.filter((s) => s.score > 0),
    (s) => [-s.score, s.i],
  )) {
    // Cut, so one reference table cannot crowd out the rest.
    const text =
      section.text.length > limit ? `${section.text.slice(0, limit).replace(/\n[^\n]*$/, "")}\n…` : section.text;

    if (used + text.length > budget) {
      break;
    }
    hits.push({ ...section, text });
    used += text.length;
  }

  return hits;
}

/** The messages for one question and the labels of the docs in them. `mapping` is empty unless names are redacted. */
export function buildChatMessages(
  question: string,
  history: Message[],
  payload: unknown,
  mapping: NameMapping,
  docs: Section[] = data.docs,
): { messages: Message[]; sources: string[] } {
  const recent = history.slice(-HISTORY_TURNS);
  const previous = recent.findLast((turn) => turn.role === "user")?.content ?? "";
  const isPinned = (s: Section) => labelOf(s) === QUERY_REFERENCE;
  const pinned = docs.filter(isPinned);
  const budget = DOCS_BUDGET - sum(pinned.map((s) => s.text.length));
  const hits = [...pinned, ...searchDocs(`${question}\n${previous}`, budget, docs).filter((s) => !isPinned(s))];
  const pages = [...new Set(docs.map((s) => s.page))].join(", ");
  const excerpts = hits.map((s) => `### ${labelOf(s)}\n${s.text}`).join("\n\n") || "(no matching section)";

  return {
    messages: [
      {
        role: "system",
        content:
          `${data.assistantPrompt}\n\nCluster summary:\n${JSON.stringify(payload)}\n\n` +
          `Documentation pages: ${pages}\n\nDocumentation excerpts:\n${excerpts}`,
      },
      ...recent.map(({ role, content }) => ({ role, content: redactText(content, mapping) })),
      { role: "user", content: redactText(question, mapping) },
    ],
    sources: hits.map(labelOf),
  };
}
