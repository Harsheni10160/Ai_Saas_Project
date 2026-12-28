import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { GeminiApiError, streamGeminiContent } from "@/lib/gemini";
import { prepareChatContext } from "@/lib/rag-chat";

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

        // 3. Prepare conversational + RAG system prompt and sanitized history
        const { systemPrompt, safeHistory } = await prepareChatContext(
            workspaceId,
            message,
            body.conversationHistory,
            5
        );

        // 4. Create Gemini Stream
        const tokenStream = await streamGeminiContent({
            systemPrompt,
            messages: [...safeHistory, { role: "user", content: message }],
            temperature: 0.35,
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
