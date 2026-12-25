import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { generateRAGResponse } from "@/lib/rag-chat";
import { getWidgetCorsHeaders, resolveWidgetCorsOrigin } from "@/lib/cors";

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

export async function OPTIONS(req: NextRequest) {
    const originHeader = req.headers.get("origin");
    const requestOrigin = new URL(req.url).origin;
    if (originHeader && !resolveWidgetCorsOrigin(originHeader, requestOrigin)) {
        return new NextResponse("CORS origin not allowed", {
            status: 403,
            headers: { Vary: "Origin" },
        });
    }

    return new NextResponse(null, {
        status: 204,
        headers: getWidgetCorsHeaders(req, "POST, OPTIONS"),
    });
}

export async function POST(req: NextRequest) {
    const corsHeaders = getWidgetCorsHeaders(req, "POST, OPTIONS");

    try {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const workspaceKey = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
        const message = typeof body.message === "string" ? body.message.trim() : "";
        const sessionId =
            typeof body.sessionId === "string" && body.sessionId.trim()
                ? body.sessionId.trim()
                : "widget-default-session";

        if (!workspaceKey || !message) {
            return NextResponse.json(
                { error: "Missing required fields" },
                { status: 400, headers: corsHeaders }
            );
        }

        // Validate workspace exists using the public widget key
        const workspace = await prisma.workspace.findUnique({
            where: { widgetPublicKey: workspaceKey },
            select: {
                id: true,
                widgetEnabled: true,
            },
        });

        if (!workspace) {
            return NextResponse.json(
                { error: "Invalid workspace" },
                { status: 404, headers: corsHeaders }
            );
        }

        if (!workspace.widgetEnabled) {
            return NextResponse.json(
                { error: "Widget is disabled for this workspace" },
                { status: 403, headers: corsHeaders }
            );
        }

        const conversationHistory = Array.isArray(body.conversationHistory)
            ? body.conversationHistory
            : [];

        // Find or create conversation using internal workspace ID
        const conversation = await getOrCreateConversation(workspace.id, sessionId);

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
            workspace.id,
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

        // Update workspace query count using internal ID
        await prisma.workspace.update({
            where: { id: workspace.id },
            data: { monthlyQueries: { increment: 1 } },
        });

        return NextResponse.json(
            { response, sources },
            { headers: corsHeaders }
        );
    } catch (error: unknown) {
        console.error("WIDGET_CHAT_ERROR:", {
            message: error instanceof Error ? error.message : String(error),
        });
        return NextResponse.json(
            { error: "Internal error" },
            { status: 500, headers: corsHeaders }
        );
    }
}
