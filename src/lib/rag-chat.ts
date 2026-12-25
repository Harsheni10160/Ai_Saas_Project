import { createEmbedding } from "./embeddings";
import { ChatMessageInput, generateGeminiContent } from "./gemini";
import { findRelevantChunks, RelevantChunk } from "./vector-search";

export async function generateRAGResponse(
    workspaceId: string,
    userMessage: string,
    conversationHistory: Array<{ role: string; content: string }> = []
): Promise<{
    response: string;
    sources: string[];
}> {
    let relevantChunks: RelevantChunk[] = [];
    try {
        const queryEmbedding = await createEmbedding(userMessage, "RETRIEVAL_QUERY");
        relevantChunks = await findRelevantChunks(workspaceId, queryEmbedding, 5, userMessage);
    } catch (ragError) {
        console.error("RAG_RETRIEVAL_ERROR:", ragError);
    }

    const context =
        relevantChunks.length > 0
            ? relevantChunks.map((chunk, i) => `[Context ${i + 1}]: ${chunk.content}`).join("\n\n")
            : "No relevant context found in your documents.";

    const systemPrompt = `You are a helpful customer support assistant. Use the following context from the company's documentation to answer questions. If you cannot find the answer in the context, say so politely.

Context:
${context}

Instructions:
- Be friendly and professional
- Answer based on the provided context
- If the context doesn't contain the answer, acknowledge it
- Keep responses concise but helpful`;

    const safeHistory: ChatMessageInput[] = Array.isArray(conversationHistory)
        ? conversationHistory
              .filter(
                  (msg): msg is { role: string; content: string } =>
                      Boolean(msg && typeof msg.content === "string" && msg.content.trim().length > 0)
              )
              .map((msg) => ({
                  role: (msg.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
                  content: msg.content,
              }))
              .slice(-20)
        : [];

    const text = await generateGeminiContent({
        systemPrompt,
        messages: [...safeHistory, { role: "user", content: userMessage }],
        temperature: 0.7,
        maxOutputTokens: 1000,
    });

    return {
        response: text.trim() || "I couldn't generate a response.",
        sources: [...new Set(relevantChunks.map((chunk) => chunk.documentId))],
    };
}
