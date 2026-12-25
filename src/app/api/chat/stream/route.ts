import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { createEmbedding } from "@/lib/embeddings";
import { ChatMessageInput, GeminiApiError, streamGeminiContent } from "@/lib/gemini";
import { findRelevantChunks } from "@/lib/vector-search";

export const dynamic = "force-dynamic";

async function getOrCreateConversation(workspaceId: string, sessionId: string) {
    const existing = await prisma.conversation.findUnique({
        where: {
            workspaceId_sessionId: { workspaceId, sessionId },
        },
    });

    if (existing) {
        return existing;
    }

    try {
        return await prisma.conversation.create({
            data: { workspaceId, sessionId },
        });
    } catch (error) {
        // Handle concurrent creation race on @@unique([workspaceId, sessionId])
        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: string }).code === "P2002"
        ) {
            const retried = await prisma.conversation.findUnique({
                where: {
                    workspaceId_sessionId: { workspaceId, sessionId },
                },
            });
            if (retried) return retried;
        }
        throw error;
    }
}

export async function POST(req: NextRequest) {
    try {
        const session = await getServerSession(authOptions);
        if (!session?.user?.id) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
        const message = typeof body.message === "string" ? body.message.trim() : "";
        const sessionId =
            typeof body.sessionId === "string" && body.sessionId.trim()
                ? body.sessionId.trim()
                : "default-session";

        if (!workspaceId || !message) {
            return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
        }

        // Verify user belongs to the target workspace before any DB writes or AI calls
        const membership = await prisma.workspaceMember.findFirst({
            where: {
                workspaceId,
                userId: session.user.id,
            },
            select: { id: true },
        });

        if (!membership) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }

        const safeHistory: ChatMessageInput[] = Array.isArray(body.conversationHistory)
            ? body.conversationHistory
                  .filter(
                      (msg): msg is { role?: unknown; content?: unknown } =>
                          Boolean(msg && typeof msg === "object")
                  )
                  .map((msg) => ({
                      role: (msg.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
                      content: typeof msg.content === "string" ? msg.content : "",
                  }))
                  .filter((msg) => msg.content.trim().length > 0)
                  .slice(-20)
            : [];

        // 1. Get or create conversation
        const conversation = await getOrCreateConversation(workspaceId, sessionId);

        // 2. Save user message immediately
        await prisma.message.create({
            data: {
                conversationId: conversation.id,
                role: "user",
                content: message,
            },
        });

        // 3. RAG: Retrieve relevant context (semantic vector search with lexical fallback)
        let context = "";
        try {
            const queryEmbedding = await createEmbedding(message, "RETRIEVAL_QUERY");
            const chunks = await findRelevantChunks(workspaceId, queryEmbedding, 3, message);

            if (chunks && chunks.length > 0) {
                context = chunks.map((c) => c.content).join("\n\n");
            }
        } catch (ragError) {
            console.error("RAG_RETRIEVAL_ERROR:", ragError);
        }

        // 4. Prepare System Prompt
        let systemPrompt = "";
        if (context) {
            systemPrompt = `You are a helpful AI support agent for the workspace. 
            Use the following context from uploaded documents to answer the user's question. 
            Answer strictly based on the context. If the answer is not in the context, say: "This information is not available in the uploaded documents."

            Context:
            ${context}`;
        } else {
            // Fallback when no documents are found or RAG fails
            systemPrompt = `You are a helpful AI support agent. 
            Important: No relevant documentation was found for this query. 
            Respond exactly with: "This information is not available in the uploaded documents."`;
        }

        // 5. Create Gemini Stream
        const tokenStream = await streamGeminiContent({
            systemPrompt,
            messages: [...safeHistory, { role: "user", content: message }],
            temperature: 0.1,
            maxOutputTokens: 1000,
            signal: req.signal,
        });

        // 6. Transform into a plain-text stream and persist the assistant message
        const encoder = new TextEncoder();
        let closed = false;

        const stream = new ReadableStream({
            async start(controller) {
                let fullContent = "";
                try {
                    for await (const content of tokenStream) {
                        if (closed || req.signal.aborted) {
                            break;
                        }
                        if (content) {
                            fullContent += content;
                            controller.enqueue(encoder.encode(content));
                        }
                    }

                    if (fullContent.trim()) {
                        await prisma.message
                            .create({
                                data: {
                                    conversationId: conversation.id,
                                    role: "assistant",
                                    content: fullContent,
                                },
                            })
                            .catch((err: unknown) =>
                                console.error("Failed to save assistant message:", err)
                            );
                    }

                    if (!closed) {
                        closed = true;
                        controller.close();
                    }
                } catch (error) {
                    if (!closed) {
                        closed = true;
                        console.error("Stream generation error:", error);
                        controller.error(error);
                    }
                }
            },
            cancel() {
                closed = true;
            },
        });

        return new NextResponse(stream, {
            headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            },
        });
    } catch (error: unknown) {
        if (error instanceof GeminiApiError) {
            console.error("STREAM_GEMINI_ERROR:", {
                code: error.code,
                status: error.status,
                isRateLimit: error.isRateLimit,
                message: error.message,
            });
            const status = error.status >= 400 && error.status < 600 ? error.status : 500;
            return NextResponse.json({ error: error.message }, { status });
        }

        const errMessage = error instanceof Error ? error.message : "Internal Server Error";
        console.error("STREAM_ERROR:", errMessage);
        return NextResponse.json({ error: errMessage }, { status: 500 });
    }
}
