import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generateRAGResponse } from "@/lib/rag-chat";

async function getOrCreateConversation(workspaceId: string, sessionId: string) {
    const existing = await prisma.conversation.findUnique({
        where: { workspaceId_sessionId: { workspaceId, sessionId } },
    });
    if (existing) return existing;

    try {
        return await prisma.conversation.create({
            data: { workspaceId, sessionId },
        });
    } catch (error: unknown) {
        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: string }).code === "P2002"
        ) {
            const retried = await prisma.conversation.findUnique({
                where: { workspaceId_sessionId: { workspaceId, sessionId } },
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

        const conversationHistory = Array.isArray(body.conversationHistory)
            ? body.conversationHistory
            : [];

        // Find or create conversation
        const conversation = await getOrCreateConversation(workspaceId, sessionId);

        // Save user message
        await prisma.message.create({
            data: {
                conversationId: conversation.id,
                role: "user",
                content: message,
            },
        });

        // Generate AI response
        const { response, sources } = await generateRAGResponse(
            workspaceId,
            message,
            conversationHistory
        );

        // Save AI response
        await prisma.message.create({
            data: {
                conversationId: conversation.id,
                role: "assistant",
                content: response,
                sources,
            },
        });

        // Update workspace query count
        await prisma.workspace.update({
            where: { id: workspaceId },
            data: { monthlyQueries: { increment: 1 } },
        });

        return NextResponse.json({ response, sources });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Internal error";
        const status =
            typeof error === "object" &&
            error !== null &&
            "status" in error &&
            typeof (error as { status?: unknown }).status === "number"
                ? (error as { status: number }).status
                : 500;
        console.error("CHAT_ERROR_DETAIL:", { message });
        return NextResponse.json({ error: message }, { status });
    }
}
