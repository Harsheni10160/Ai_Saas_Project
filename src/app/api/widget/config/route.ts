import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getWidgetCorsHeaders, resolveWidgetCorsOrigin } from "@/lib/cors";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
    const corsHeaders = getWidgetCorsHeaders(req, "GET, OPTIONS");

    try {
        const { searchParams } = new URL(req.url);
        const key = searchParams.get("key")?.trim();

        if (!key) {
            return new NextResponse("Widget key is required", { status: 400, headers: corsHeaders });
        }

        const workspace = await prisma.workspace.findUnique({
            where: {
                widgetPublicKey: key,
            },
            select: {
                id: true,
                name: true,
                chatbotName: true,
                primaryColor: true,
                logoUrl: true,
                widgetEnabled: true,
            },
        });

        if (!workspace) {
            return new NextResponse("Invalid widget key", { status: 404, headers: corsHeaders });
        }

        if (!workspace.widgetEnabled) {
            return NextResponse.json(
                { error: "Widget is disabled for this workspace" },
                { status: 403, headers: corsHeaders }
            );
        }

        return NextResponse.json(workspace, { headers: corsHeaders });
    } catch (error) {
        console.error("[WIDGET_CONFIG_GET]", error);
        return new NextResponse("Internal Error", { status: 500, headers: corsHeaders });
    }
}

export async function OPTIONS(req: Request) {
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
        headers: {
            ...getWidgetCorsHeaders(req, "GET, OPTIONS"),
            "Access-Control-Max-Age": "86400",
        },
    });
}
