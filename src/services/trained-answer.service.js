import { toCsv } from '../lib/csv.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import {
  LIMITS,
  bestMatch,
  normalize,
  pairsFromRows,
  pairsFromText,
  splitVariations,
} from '../lib/qa-match.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { parseDelimited, readXlsxRows } from '../parsers/tabular.parser.js';

const log = createLogger('trained-answers');

/** A 422 whose message is the sentence the screen shows. */
const invalid = (message, details = [{ message }]) => new ValidationError(details, message);

/**
 * AI Questions Training (2026-11-18): questions the workspace answered itself.
 *
 * A published pair is checked before retrieval (agent-graph.service.js) and,
 * when it matches, its answer is sent exactly as written. Drafts — every
 * imported or pasted pair — are never sent: they wait for somebody to read
 * them, because a spreadsheet of 400 answers typed by someone else is exactly
 * where a wrong price hides.
 */

const SELECT = {
  id: true,
  question: true,
  variations: true,
  answer: true,
  status: true,
  source: true,
  hits: true,
  lastUsedAt: true,
  createdAt: true,
  updatedAt: true,
};

async function assertAgent(tenantId, agentId) {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true },
  });
  if (!agent) throw new NotFoundError('Agent');
}

async function findOwn(tenantId, agentId, id) {
  const row = await prisma.trainedAnswer.findFirst({ where: { id, tenantId, agentId }, select: SELECT });
  if (!row) throw new NotFoundError('Trained answer');
  return row;
}

/** Existing questions and variations, normalised — what an import is checked against. */
async function knownQuestions(tenantId, agentId, exceptId) {
  const rows = await prisma.trainedAnswer.findMany({
    where: { tenantId, agentId, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { question: true },
  });
  return new Set(rows.map((row) => normalize(row.question)));
}

function cleanInput({ question, answer, variations }) {
  const q = String(question ?? '').trim();
  const a = String(answer ?? '').trim();
  if (!q || !a) throw invalid('A question and its answer are both needed.');
  const list = Array.isArray(variations) ? variations.join('\n') : variations;
  return { question: q, answer: a, variations: splitVariations(list, q) };
}

export async function listAnswers(tenantId, agentId, { status, search, limit = 50, offset = 0 } = {}) {
  await assertAgent(tenantId, agentId);
  const term = String(search ?? '').trim();
  const where = {
    tenantId,
    agentId,
    ...(status ? { status } : {}),
    ...(term
      ? {
          OR: [
            { question: { contains: term, mode: 'insensitive' } },
            { answer: { contains: term, mode: 'insensitive' } },
            { variations: { has: term } },
          ],
        }
      : {}),
  };
  const [items, total, grouped] = await Promise.all([
    prisma.trainedAnswer.findMany({
      where,
      select: SELECT,
      // Drafts first: they are the ones waiting on somebody.
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.trainedAnswer.count({ where }),
    prisma.trainedAnswer.groupBy({ by: ['status'], where: { tenantId, agentId }, _count: { _all: true } }),
  ]);
  const counts = { DRAFT: 0, PUBLISHED: 0 };
  for (const group of grouped) counts[group.status] = group._count._all;
  return { items, total, counts, limits: LIMITS };
}

export async function createAnswer(tenantId, agentId, input, userId) {
  await assertAgent(tenantId, agentId);
  const pair = cleanInput(input);
  if ((await prisma.trainedAnswer.count({ where: { tenantId, agentId } })) >= LIMITS.perAgent) {
    throw invalid(`An agent can have at most ${LIMITS.perAgent} trained answers.`);
  }
  if ((await knownQuestions(tenantId, agentId)).has(normalize(pair.question))) {
    throw new ConflictError('This question is already trained. Edit the existing answer instead.');
  }
  return prisma.trainedAnswer.create({
    data: {
      tenantId,
      agentId,
      ...pair,
      // Typed by hand on the training screen: it has been read by the person who wrote it.
      status: input.status ?? 'PUBLISHED',
      source: 'manual',
      createdById: userId ?? null,
    },
    select: SELECT,
  });
}

export async function updateAnswer(tenantId, agentId, id, patch) {
  await assertAgent(tenantId, agentId);
  const current = await findOwn(tenantId, agentId, id);
  const next = cleanInput({
    question: patch.question ?? current.question,
    answer: patch.answer ?? current.answer,
    variations: patch.variations ?? current.variations,
  });
  if (
    normalize(next.question) !== normalize(current.question) &&
    (await knownQuestions(tenantId, agentId, id)).has(normalize(next.question))
  ) {
    throw new ConflictError('Another trained answer already has this question.');
  }
  return prisma.trainedAnswer.update({
    where: { id },
    data: { ...next, ...(patch.status ? { status: patch.status } : {}) },
    select: SELECT,
  });
}

export async function deleteAnswer(tenantId, agentId, id) {
  await assertAgent(tenantId, agentId);
  await findOwn(tenantId, agentId, id);
  await prisma.trainedAnswer.delete({ where: { id } });
  return { id, deleted: true };
}

/** Publish (or move back to draft) the given pairs, or every draft. */
export async function setStatus(tenantId, agentId, { ids, allDrafts = false, status }) {
  await assertAgent(tenantId, agentId);
  if (!allDrafts && !ids?.length) throw invalid('Choose which answers to change.');
  const { count } = await prisma.trainedAnswer.updateMany({
    where: { tenantId, agentId, ...(allDrafts ? { status: 'DRAFT' } : { id: { in: ids } }) },
    data: { status },
  });
  return { updated: count, status };
}

/**
 * Add pairs as drafts, skipping any whose question is already trained (or
 * repeats earlier in the same import).
 */
export async function importPairs(tenantId, agentId, { pairs, source = 'import', skipped = 0 }, userId) {
  await assertAgent(tenantId, agentId);
  if (!pairs.length) {
    throw invalid(
      'No question and answer pairs were found. Use a "question" and an "answer" column, or Q: / A: lines.',
    );
  }
  if (pairs.length > LIMITS.perImport) {
    throw invalid(`Import at most ${LIMITS.perImport} pairs at a time.`);
  }

  const known = await knownQuestions(tenantId, agentId);
  const room = LIMITS.perAgent - (await prisma.trainedAnswer.count({ where: { tenantId, agentId } }));
  const fresh = [];
  let duplicates = 0;
  for (const pair of pairs) {
    const key = normalize(pair.question);
    if (known.has(key)) {
      duplicates += 1;
      continue;
    }
    known.add(key);
    fresh.push(pair);
  }
  if (fresh.length > room) {
    throw invalid(
      `This would pass the limit of ${LIMITS.perAgent} trained answers for an agent (room for ${Math.max(room, 0)} more).`,
    );
  }

  if (fresh.length) {
    await prisma.trainedAnswer.createMany({
      data: fresh.map((pair) => ({
        tenantId,
        agentId,
        question: pair.question,
        answer: pair.answer,
        variations: pair.variations ?? [],
        status: 'DRAFT',
        source,
        createdById: userId ?? null,
      })),
    });
  }
  return { added: fresh.length, duplicates, skipped, status: 'DRAFT' };
}

/** Pasted text: Q:/A: blocks, or one `question | answer` per line. */
export function importText(tenantId, agentId, text, userId) {
  return importPairs(tenantId, agentId, { ...pairsFromText(text), source: 'bulk' }, userId);
}

/** A CSV or an .xlsx file's bytes. */
export function importFile(tenantId, agentId, { buffer, filename }, userId) {
  const isXlsx = /\.xlsx$/i.test(filename ?? '') || buffer.subarray(0, 2).toString('latin1') === 'PK';
  let rows;
  if (isXlsx) {
    rows = readXlsxRows(buffer);
  } else {
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    rows = parseDelimited(text, delimiterOf(text.split('\n', 1)[0]));
  }
  return importPairs(tenantId, agentId, { ...pairsFromRows(rows), source: 'import' }, userId);
}

/** Tab (a sheet saved as text), semicolon (Excel in many locales), else comma. */
function delimiterOf(firstLine) {
  if (firstLine.includes('\t')) return '\t';
  if (firstLine.includes(';') && !firstLine.includes(',')) return ';';
  return ',';
}

/** Everything, as a CSV a spreadsheet opens — and that `importFile` reads back. */
export async function exportCsv(tenantId, agentId) {
  await assertAgent(tenantId, agentId);
  const rows = await prisma.trainedAnswer.findMany({
    where: { tenantId, agentId },
    select: SELECT,
    orderBy: { createdAt: 'asc' },
  });
  return toCsv(
    [
      { key: 'question', label: 'Question' },
      { key: 'answer', label: 'Answer' },
      { key: 'variations', label: 'Variations', map: (row) => row.variations.join(' | ') },
      { key: 'status', label: 'Status' },
      { key: 'hits', label: 'Times used' },
    ],
    rows,
  );
}

/** Which pair would answer a question — drafts included, so a draft can be tried before it is published. */
export async function testQuestion(tenantId, agentId, question) {
  await assertAgent(tenantId, agentId);
  const entries = await prisma.trainedAnswer.findMany({
    where: { tenantId, agentId },
    select: { id: true, question: true, variations: true, answer: true, status: true },
  });
  const match = bestMatch(question, entries);
  return match
    ? { matched: true, score: match.score, matchedText: match.matched, answer: match.entry }
    : { matched: false };
}

/**
 * The published answer for a visitor's question, or null (agent-graph step 0b).
 *
 * Runs as system because it is called from channels (WhatsApp, the widget)
 * where no workspace user is signed in; the tenant and agent are in the filter.
 */
export async function findTrainedAnswer(tenantId, agentId, question) {
  const entries = await runAsSystem('match a trained answer', () =>
    prisma.trainedAnswer.findMany({
      where: { tenantId, agentId, status: 'PUBLISHED' },
      select: { id: true, question: true, variations: true, answer: true },
    }),
  );
  if (!entries.length) return null;
  const match = bestMatch(question, entries);
  if (!match) return null;

  // Counted for the training screen ("used 14 times"); never worth failing an answer over.
  runAsSystem('count a trained answer', () =>
    prisma.trainedAnswer.update({
      where: { id: match.entry.id },
      data: { hits: { increment: 1 }, lastUsedAt: new Date() },
    }),
  ).catch((error) => log.warn({ err: error }, 'Could not count a trained answer'));

  return match;
}
