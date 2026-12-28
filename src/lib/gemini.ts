const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export const DEFAULT_GEMINI_CHAT_MODEL =
    process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_EMBEDDING_MODEL =
    process.env.GEMINI_EMBEDDING_MODEL?.trim() || "gemini-embedding-001";
export const GEMINI_EMBEDDING_DIMENSIONS = 1536;

export type ChatMessageInput = {
    role: "user" | "assistant" | "system";
    content: string;
};

export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export class GeminiApiError extends Error {
    status: number;
    code: string;
    isRateLimit: boolean;
    isMissingKey: boolean;

    constructor(
        message: string,
        options: {
            status?: number;
            code?: string;
            isRateLimit?: boolean;
            isMissingKey?: boolean;
        } = {}
    ) {
        super(message);
        this.name = "GeminiApiError";
        this.status = options.status ?? 500;
        this.code = options.code ?? "GEMINI_API_ERROR";
        this.isRateLimit = options.isRateLimit ?? this.status === 429;
        this.isMissingKey = options.isMissingKey ?? false;
    }
}

export function getGeminiApiKey(): string {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
        throw new GeminiApiError("GEMINI_API_KEY is not configured", {
            status: 500,
            code: "MISSING_API_KEY",
            isMissingKey: true,
        });
    }
    return apiKey;
}

function toGeminiContents(messages: ChatMessageInput[]) {
    const normalized: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];

    for (const msg of messages) {
        if (!msg || msg.role === "system" || typeof msg.content !== "string") continue;
        const text = msg.content.trim();
        if (!text) continue;

        const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
        // Gemini conversations should begin with a user turn
        if (normalized.length === 0 && role === "model") {
            continue;
        }

        const prev = normalized[normalized.length - 1];
        if (prev && prev.role === role) {
            prev.parts.push({ text });
        } else {
            normalized.push({ role, parts: [{ text }] });
        }
    }

    return normalized;
}

interface GeminiResponsePart {
    text?: unknown;
}

interface GeminiGenerateResponse {
    candidates?: Array<{
        content?: {
            parts?: GeminiResponsePart[];
        };
        finishReason?: string;
    }>;
    promptFeedback?: {
        blockReason?: string;
    };
    error?: {
        code?: number;
        message?: string;
        status?: string;
    };
}

function extractTextFromCandidate(payload: GeminiGenerateResponse): string {
    const parts = payload.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return "";
    return parts
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("");
}

async function buildGeminiHttpError(res: Response, operation: string): Promise<GeminiApiError> {
    let message = `Gemini ${operation} failed with HTTP ${res.status}`;
    let code = `HTTP_${res.status}`;

    try {
        const raw = await res.text();
        if (raw) {
            const parsed = JSON.parse(raw) as GeminiGenerateResponse;
            if (parsed?.error?.message) {
                message = parsed.error.message;
            }
            if (parsed?.error?.status) {
                code = parsed.error.status;
            }
        }
    } catch {
        // Keep safe HTTP status message if response body is non-JSON
    }

    return new GeminiApiError(message, {
        status: res.status,
        code,
        isRateLimit: res.status === 429,
    });
}

export interface GeminiChatOptions {
    systemPrompt: string;
    messages: ChatMessageInput[];
    temperature?: number;
    maxOutputTokens?: number;
    model?: string;
    signal?: AbortSignal;
}

export async function generateGeminiContent(options: GeminiChatOptions): Promise<string> {
    const apiKey = getGeminiApiKey();
    const model = options.model || DEFAULT_GEMINI_CHAT_MODEL;
    const contents = toGeminiContents(options.messages);

    if (contents.length === 0) {
        throw new GeminiApiError("At least one non-empty user message is required", {
            status: 400,
            code: "INVALID_REQUEST",
        });
    }

    const res = await fetch(
        `${GEMINI_API_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
                systemInstruction: {
                    parts: [{ text: options.systemPrompt }],
                },
                contents,
                generationConfig: {
                    temperature: options.temperature ?? 0.1,
                    maxOutputTokens: options.maxOutputTokens ?? 1000,
                },
            }),
            signal: options.signal,
        }
    );

    if (!res.ok) {
        throw await buildGeminiHttpError(res, "generateContent");
    }

    let payload: GeminiGenerateResponse;
    try {
        payload = (await res.json()) as GeminiGenerateResponse;
    } catch {
        throw new GeminiApiError("Malformed JSON response from Gemini generateContent", {
            status: 502,
            code: "MALFORMED_RESPONSE",
        });
    }

    if (payload.error) {
        throw new GeminiApiError(payload.error.message || "Gemini API error", {
            status: payload.error.code || 502,
            code: payload.error.status || "GEMINI_API_ERROR",
        });
    }

    if (payload.promptFeedback?.blockReason) {
        throw new GeminiApiError(
            `Gemini blocked prompt: ${payload.promptFeedback.blockReason}`,
            { status: 400, code: "PROMPT_BLOCKED" }
        );
    }

    if (!Array.isArray(payload.candidates) || payload.candidates.length === 0) {
        throw new GeminiApiError("Gemini returned no response candidates", {
            status: 502,
            code: "MALFORMED_RESPONSE",
        });
    }

    return extractTextFromCandidate(payload);
}

export async function streamGeminiContent(
    options: GeminiChatOptions
): Promise<AsyncGenerator<string, void, unknown>> {
    const apiKey = getGeminiApiKey();
    const model = options.model || DEFAULT_GEMINI_CHAT_MODEL;
    const contents = toGeminiContents(options.messages);

    if (contents.length === 0) {
        throw new GeminiApiError("At least one non-empty user message is required", {
            status: 400,
            code: "INVALID_REQUEST",
        });
    }

    const res = await fetch(
        `${GEMINI_API_BASE_URL}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
                systemInstruction: {
                    parts: [{ text: options.systemPrompt }],
                },
                contents,
                generationConfig: {
                    temperature: options.temperature ?? 0.1,
                    maxOutputTokens: options.maxOutputTokens ?? 1000,
                },
            }),
            signal: options.signal,
        }
    );

    if (!res.ok) {
        throw await buildGeminiHttpError(res, "streamGenerateContent");
    }

    if (!res.body) {
        throw new GeminiApiError("Gemini returned an empty stream body", {
            status: 502,
            code: "MALFORMED_RESPONSE",
        });
    }

    const reader = res.body.getReader();

    async function* sseTokenGenerator(): AsyncGenerator<string, void, unknown> {
        const decoder = new TextDecoder();
        let buffer = "";

        const parseSseLine = (rawLine: string): string | null => {
            const line = rawLine.trimEnd();
            if (!line.startsWith("data:")) return null;

            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") return null;

            let parsed: GeminiGenerateResponse;
            try {
                parsed = JSON.parse(dataStr) as GeminiGenerateResponse;
            } catch {
                throw new GeminiApiError("Malformed SSE JSON chunk from Gemini", {
                    status: 502,
                    code: "MALFORMED_RESPONSE",
                });
            }

            if (parsed.error) {
                throw new GeminiApiError(parsed.error.message || "Gemini stream error", {
                    status: parsed.error.code || 502,
                    code: parsed.error.status || "GEMINI_STREAM_ERROR",
                    isRateLimit: parsed.error.code === 429,
                });
            }

            if (parsed.promptFeedback?.blockReason) {
                throw new GeminiApiError(
                    `Gemini blocked prompt: ${parsed.promptFeedback.blockReason}`,
                    { status: 400, code: "PROMPT_BLOCKED" }
                );
            }

            const text = extractTextFromCandidate(parsed);
            return text || null;
        };

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop() ?? "";

                for (const line of lines) {
                    const text = parseSseLine(line);
                    if (text) yield text;
                }
            }

            buffer += decoder.decode();
            if (buffer.trim()) {
                for (const line of buffer.split("\n")) {
                    const text = parseSseLine(line);
                    if (text) yield text;
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    return sseTokenGenerator();
}

export interface GeminiEmbeddingOptions {
    text: string;
    taskType: EmbeddingTaskType;
    dimensions?: number;
    model?: string;
    signal?: AbortSignal;
}

interface GeminiEmbedResponse {
    embedding?: {
        values?: unknown;
    };
    error?: {
        code?: number;
        message?: string;
        status?: string;
    };
}

export async function createGeminiEmbedding(
    options: GeminiEmbeddingOptions
): Promise<number[]> {
    const normalizedText = options.text.replace(/\s+/g, " ").trim();
    if (!normalizedText) {
        return [];
    }

    const apiKey = getGeminiApiKey();
    const model = options.model || DEFAULT_GEMINI_EMBEDDING_MODEL;
    const dimensions = options.dimensions ?? GEMINI_EMBEDDING_DIMENSIONS;

    const res = await fetch(
        `${GEMINI_API_BASE_URL}/models/${encodeURIComponent(model)}:embedContent`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
                model: `models/${model}`,
                taskType: options.taskType,
                outputDimensionality: dimensions,
                content: {
                    parts: [{ text: normalizedText }],
                },
            }),
            signal: options.signal,
        }
    );

    if (!res.ok) {
        throw await buildGeminiHttpError(res, "embedContent");
    }

    let payload: GeminiEmbedResponse;
    try {
        payload = (await res.json()) as GeminiEmbedResponse;
    } catch {
        throw new GeminiApiError("Malformed JSON response from Gemini embedContent", {
            status: 502,
            code: "MALFORMED_RESPONSE",
        });
    }

    const values = payload?.embedding?.values;
    if (
        !Array.isArray(values) ||
        values.length !== dimensions ||
        values.some((v) => typeof v !== "number" || !Number.isFinite(v)) ||
        values.every((v) => v === 0)
    ) {
        throw new GeminiApiError(
            `Invalid Gemini embedding vector (expected ${dimensions} non-zero finite numbers)`,
            { status: 502, code: "MALFORMED_EMBEDDING" }
        );
    }

    return values as number[];
}
