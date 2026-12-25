import {
    createGeminiEmbedding,
    EmbeddingTaskType,
    GEMINI_EMBEDDING_DIMENSIONS,
    GeminiApiError,
} from "./gemini";

export const EMBEDDING_DIMENSIONS = GEMINI_EMBEDDING_DIMENSIONS;

/**
 * Validates that an embedding vector has the expected dimensionality,
 * contains only finite numbers, and is not a legacy all-zero fallback vector.
 */
export function isValidEmbedding(
    embedding: unknown,
    expectedDimensions: number = EMBEDDING_DIMENSIONS
): embedding is number[] {
    if (!Array.isArray(embedding) || embedding.length !== expectedDimensions) {
        return false;
    }

    let hasNonZero = false;
    for (let i = 0; i < embedding.length; i++) {
        const value = embedding[i];
        if (typeof value !== "number" || !Number.isFinite(value)) {
            return false;
        }
        if (value !== 0) {
            hasNonZero = true;
        }
    }

    return hasNonZero;
}

export async function createEmbedding(
    text: string,
    taskType: EmbeddingTaskType = "RETRIEVAL_QUERY"
): Promise<number[]> {
    if (!text || !text.trim()) {
        return [];
    }

    if (!process.env.GEMINI_API_KEY?.trim()) {
        console.warn("GEMINI_API_KEY is not configured; returning empty embedding for lexical fallback.");
        return [];
    }

    try {
        return await createGeminiEmbedding({
            text,
            taskType,
            dimensions: EMBEDDING_DIMENSIONS,
        });
    } catch (error) {
        if (error instanceof GeminiApiError) {
            console.error("EMBEDDING_CREATION_FAILED:", {
                code: error.code,
                status: error.status,
                isRateLimit: error.isRateLimit,
                message: error.message,
            });
        } else {
            console.error(
                "EMBEDDING_CREATION_FAILED:",
                error instanceof Error ? error.message : String(error)
            );
        }
        return [];
    }
}

export async function createEmbeddings(texts: string[]): Promise<number[][]> {
    if (!Array.isArray(texts) || texts.length === 0) {
        return [];
    }

    if (!process.env.GEMINI_API_KEY?.trim()) {
        console.warn("GEMINI_API_KEY is not configured; storing empty embeddings for lexical fallback.");
        return texts.map(() => []);
    }

    const results: number[][] = new Array(texts.length);
    const batchSize = 5;

    for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const batchEmbeddings = await Promise.all(
            batch.map((text) => createEmbedding(text, "RETRIEVAL_DOCUMENT"))
        );
        for (let j = 0; j < batchEmbeddings.length; j++) {
            results[i + j] = batchEmbeddings[j];
        }
    }

    return results;
}
