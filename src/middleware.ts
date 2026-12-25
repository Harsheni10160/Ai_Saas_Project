import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { resolveInternalCorsOrigin, resolveWidgetCorsOrigin } from "@/lib/cors";

export async function middleware(request: NextRequest) {
    const pathname = request.nextUrl.pathname;
    const isWidgetRoute = pathname.startsWith("/api/widget");
    const originHeader = request.headers.get("origin");
    const requestOrigin = request.nextUrl.origin;

    const allowedOrigin = isWidgetRoute
        ? resolveWidgetCorsOrigin(originHeader, requestOrigin)
        : resolveInternalCorsOrigin(originHeader, requestOrigin);

    const allowedMethods = isWidgetRoute
        ? "GET, POST, OPTIONS"
        : "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    const allowedHeaders = isWidgetRoute
        ? "Content-Type"
        : "Content-Type, Authorization";

    if (request.method === "OPTIONS") {
        if (originHeader && !allowedOrigin) {
            return new NextResponse("CORS origin not allowed", {
                status: 403,
                headers: { Vary: "Origin" },
            });
        }

        const preflightHeaders: Record<string, string> = {
            "Access-Control-Allow-Methods": allowedMethods,
            "Access-Control-Allow-Headers": allowedHeaders,
            "Access-Control-Max-Age": "86400",
            Vary: "Origin",
        };
        if (allowedOrigin) {
            preflightHeaders["Access-Control-Allow-Origin"] = allowedOrigin;
            if (!isWidgetRoute) {
                preflightHeaders["Access-Control-Allow-Credentials"] = "true";
            }
        }

        return new NextResponse(null, {
            status: 204,
            headers: preflightHeaders,
        });
    }

    const response = NextResponse.next();
    response.headers.set("Vary", "Origin");

    if (allowedOrigin) {
        response.headers.set("Access-Control-Allow-Origin", allowedOrigin);
        response.headers.set("Access-Control-Allow-Methods", allowedMethods);
        response.headers.set("Access-Control-Allow-Headers", allowedHeaders);
        if (!isWidgetRoute) {
            response.headers.set("Access-Control-Allow-Credentials", "true");
        }
    }

    return response;
}

export const config = {
    matcher: "/api/:path*",
};
