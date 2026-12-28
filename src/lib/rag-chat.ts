import { createEmbedding } from "./embeddings";
import { ChatMessageInput, generateGeminiContent } from "./gemini";
import { prisma } from "./prisma";
import {
    buildRetrievalQuery,
    buildSupportSystemPrompt,
    isOverviewQuery,
    isPureConversationalQuery,
} from "./prompts";
import { findRelevantChunks, RelevantChunk } from "./vector-search";

export function sanitizeConversationHistory(history: unknown): ChatMessageInput[] {
    if (!Array.isArray(history)) return [];
    return history
        .filter(
            (msg): msg is { role?: unknown; content?: unknown } =>
                Boolean(msg && typeof msg === "object")
        )
        .map((msg) => ({
            role: (msg.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
            content: typeof msg.content === "string" ? msg.content : "",
        }))
        .filter((msg) => msg.content.trim().length > 0)
        .slice(-20);
}

export async function prepareChatContext(
    workspaceId: string,
    userMessage: string,
    conversationHistory: unknown = [],
    limit: number = 5
): Promise<{
    systemPrompt: string;
    safeHistory: ChatMessageInput[];
    relevantChunks: RelevantChunk[];
}> {
    const safeHistory = sanitizeConversationHistory(conversationHistory);
    const conversationalOnly = isPureConversationalQuery(userMessage);

    const [workspace, documentCount] = await Promise.all([
        typeof prisma.workspace?.findUnique === "function"
            ? prisma.workspace.findUnique({
                  where: { id: workspaceId },
                  select: { name: true, chatbotName: true },
              })
            : Promise.resolve(null),
        typeof prisma.document?.count === "function"
            ? prisma.document.count({
                  where: { workspaceId },
              })
            : Promise.resolve<number | null>(null),
    ]);

    let relevantChunks: RelevantChunk[] = [];
    if (!conversationalOnly && (documentCount === null || documentCount > 0)) {
        try {
            const retrievalQuery = buildRetrievalQuery(userMessage, safeHistory);
            const queryEmbedding = await createEmbedding(retrievalQuery, "RETRIEVAL_QUERY");
            relevantChunks = await findRelevantChunks(
                workspaceId,
                queryEmbedding,
                limit,
                retrievalQuery,
                { allowOverviewFallback: isOverviewQuery(userMessage) }
            );
        } catch (ragError) {
            console.error("RAG_RETRIEVAL_ERROR:", ragError);
        }
    }

    const context =
        relevantChunks.length > 0
            ? relevantChunks.map((chunk, i) => `[Context ${i + 1}]: ${chunk.content}`).join("\n\n")
            : "";

    const systemPrompt = buildSupportSystemPrompt({
        context,
        workspaceName: workspace?.name ?? null,
        chatbotName: workspace?.chatbotName ?? null,
        hasDocuments: documentCount === null ? relevantChunks.length > 0 : documentCount > 0,
        isConversationalOnly: conversationalOnly,
    });

    return { systemPrompt, safeHistory, relevantChunks };
}

export async function generateRAGResponse(
    workspaceId: string,
    userMessage: string,
    conversationHistory: Array<{ role: string; content: string }> = []
): Promise<{
    response: string;
    sources: string[];
}> {
    const { systemPrompt, safeHistory, relevantChunks } = await prepareChatContext(
        workspaceId,
        userMessage,
        conversationHistory,
        5
    );

    const text = await generateGeminiContent({
        systemPrompt,
        messages: [...safeHistory, { role: "user", content: userMessage }],
        temperature: 0.35,
        maxOutputTokens: 1000,
    });

    return {
        response: text.trim() || "I couldn't generate a response.",
        sources: [...new Set(relevantChunks.map((chunk) => chunk.documentId))],
    };
}
