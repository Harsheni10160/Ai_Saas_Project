import { prisma } from "./prisma";
import { EMBEDDING_DIMENSIONS, isValidEmbedding } from "./embeddings";

export interface RelevantChunk {
    content: string;
    similarity: number;
    documentId: string;
    retrievalMode: "semantic" | "lexical";
}

const STOP_WORDS = new Set([
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "could",
    "did", "do", "does", "for", "from", "had", "has", "have", "how",
    "i", "if", "in", "is", "it", "its", "me", "my", "of", "on", "or",
    "our", "should", "that", "the", "their", "them", "there", "these",
    "they", "this", "to", "us", "was", "we", "were", "what", "when",
    "where", "which", "who", "why", "will", "with", "would", "you", "your",
]);

/**
 * Computes cosine similarity between two equal-length non-zero vectors.
 * Returns 0 if dimensions mismatch or either vector has zero magnitude.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
        return 0;
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
        const va = a[i];
        const vb = b[i];
        if (!Number.isFinite(va) || !Number.isFinite(vb)) {
            return 0;
        }
        dotProduct += va * vb;
        normA += va * va;
        normB += vb * vb;
    }

    if (normA === 0 || normB === 0) return 0;
    const score = dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
    return Number.isFinite(score) ? score : 0;
}

function tokenize(text: string): string[] {
    const rawTokens = text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((t) => t.length >= 2);

    const filtered = rawTokens.filter((t) => !STOP_WORDS.has(t));
    return filtered.length > 0 ? filtered : rawTokens;
}

export function scoreLexicalRelevance(query: string, content: string): number {
    if (!query || !content) return 0;

    const normalizedQuery = query.toLowerCase().replace(/\s+/g, " ").trim();
    const normalizedContent = content.toLowerCase();
    const queryTerms = Array.from(new Set(tokenize(normalizedQuery)));

    if (queryTerms.length === 0) return 0;

    const contentTokens = tokenize(normalizedContent);
    if (contentTokens.length === 0) return 0;

    const tokenCounts = new Map<string, number>();
    for (const token of contentTokens) {
        tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
    }

    let matchedTerms = 0;
    let termFrequencyScore = 0;

    for (const term of queryTerms) {
        const exactCount = tokenCounts.get(term) ?? 0;
        if (exactCount > 0) {
            matchedTerms += 1;
            termFrequencyScore += Math.min(exactCount, 3) / 3;
            continue;
        }

        // Partial prefix/substring match for plurals or inflections (terms >= 4 chars)
        if (term.length >= 4 && normalizedContent.includes(term)) {
            matchedTerms += 0.7;
            termFrequencyScore += 0.4;
        }
    }

    if (matchedTerms === 0) return 0;

    const coverage = matchedTerms / queryTerms.length;
    const tfAvg = termFrequencyScore / queryTerms.length;
    const phraseBonus =
        normalizedQuery.length >= 4 && normalizedContent.includes(normalizedQuery) ? 0.25 : 0;

    return Math.min(1, coverage * 0.7 + tfAvg * 0.3 + phraseBonus);
}

export function rankChunksHybrid(
    chunks: Array<{ content: string; documentId: string; embedding: number[] }>,
    queryEmbedding: number[],
    limit: number = 5,
    queryText?: string
): RelevantChunk[] {
    if (chunks.length === 0 || limit <= 0) {
        return [];
    }

    const hasValidQueryVector = isValidEmbedding(queryEmbedding, EMBEDDING_DIMENSIONS);
    const semanticCandidates: RelevantChunk[] = [];
    const fallbackCandidates: Array<{ content: string; documentId: string }> = [];

    for (const chunk of chunks) {
        if (hasValidQueryVector && isValidEmbedding(chunk.embedding, EMBEDDING_DIMENSIONS)) {
            const similarity = cosineSimilarity(queryEmbedding, chunk.embedding);
            if (similarity > 0) {
                semanticCandidates.push({
                    content: chunk.content,
                    documentId: chunk.documentId,
                    similarity,
                    retrievalMode: "semantic",
                });
            }
        } else {
            fallbackCandidates.push({
                content: chunk.content,
                documentId: chunk.documentId,
            });
        }
    }

    semanticCandidates.sort((a, b) => b.similarity - a.similarity);

    // If query embedding failed or no valid semantic chunks exist, use lexical retrieval
    if (!hasValidQueryVector || semanticCandidates.length === 0) {
        if (!queryText || !queryText.trim()) {
            return [];
        }

        const lexicalPool = hasValidQueryVector ? fallbackCandidates : chunks;
        const lexicalMatches: RelevantChunk[] = lexicalPool
            .map((chunk) => ({
                content: chunk.content,
                documentId: chunk.documentId,
                similarity: scoreLexicalRelevance(queryText, chunk.content),
                retrievalMode: "lexical" as const,
            }))
            .filter((item) => item.similarity > 0)
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);

        return lexicalMatches;
    }

    // Mixed corpus: if legacy zero/empty chunks also exist, fill remaining slots via lexical fallback
    if (fallbackCandidates.length > 0 && queryText && queryText.trim()) {
        const strongSemantic = semanticCandidates.filter((c) => c.similarity >= 0.35).slice(0, limit);
        if (strongSemantic.length >= limit) {
            return strongSemantic;
        }

        const lexicalExtras: RelevantChunk[] = fallbackCandidates
            .map((chunk) => ({
                content: chunk.content,
                documentId: chunk.documentId,
                similarity: scoreLexicalRelevance(queryText, chunk.content),
                retrievalMode: "lexical" as const,
            }))
            .filter((item) => item.similarity > 0)
            .sort((a, b) => b.similarity - a.similarity);

        return [...semanticCandidates, ...lexicalExtras]
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);
    }

    return semanticCandidates.slice(0, limit);
}

export interface FindRelevantChunksOptions {
    allowOverviewFallback?: boolean;
}

export async function findRelevantChunks(
    workspaceId: string,
    queryEmbedding: number[],
    limit: number = 5,
    queryText?: string,
    options: FindRelevantChunksOptions = {}
): Promise<RelevantChunk[]> {
    const chunks = await prisma.documentChunk.findMany({
        where: { workspaceId },
        select: {
            content: true,
            documentId: true,
            embedding: true,
        },
        orderBy: { createdAt: "asc" },
    });

    if (chunks.length === 0) {
        return [];
    }

    const hasValidQueryVector = isValidEmbedding(queryEmbedding, EMBEDDING_DIMENSIONS);
    const validChunkCount = chunks.filter((c) =>
        isValidEmbedding(c.embedding, EMBEDDING_DIMENSIONS)
    ).length;

    let results = rankChunksHybrid(chunks, queryEmbedding, limit, queryText);

    // For broad company/document overview questions when lexical keywords didn't match,
    // return opening workspace chunks so the assistant can summarize available information.
    if (results.length === 0 && options.allowOverviewFallback) {
        results = chunks.slice(0, limit).map((chunk) => ({
            content: chunk.content,
            documentId: chunk.documentId,
            similarity: 0.1,
            retrievalMode: "lexical" as const,
        }));
    }

    if (!hasValidQueryVector || validChunkCount === 0) {
        console.warn("RAG_LEXICAL_FALLBACK_USED:", {
            workspaceId,
            reason: !hasValidQueryVector
                ? "query_embedding_unavailable"
                : "no_valid_chunk_embeddings",
            totalChunks: chunks.length,
            matchedChunks: results.length,
        });
    }

    return results;
}
