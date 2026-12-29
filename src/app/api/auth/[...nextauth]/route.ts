import NextAuth from "next-auth";
import { NextResponse, type NextRequest } from "next/server";
import { buildAuthOptions, isGoogleOAuthConfigured } from "@/lib/auth";

export const dynamic = "force-dynamic";

async function handler(
    req: NextRequest,
    context: { params: { nextauth: string[] } }
) {
    const nextauth = context?.params?.nextauth;
    const action = Array.isArray(nextauth) ? nextauth[0] : undefined;
    const providerId = Array.isArray(nextauth) ? nextauth[1] : undefined;

    if (
        providerId === "google" &&
        (action === "callback" || action === "signin") &&
        !isGoogleOAuthConfigured()
    ) {
        console.error("NEXTAUTH_GOOGLE_MISCONFIGURED:", {
            action,
            hasClientId: Boolean(process.env.GOOGLE_CLIENT_ID?.trim()),
            hasClientSecret: Boolean(process.env.GOOGLE_CLIENT_SECRET?.trim()),
        });
        return NextResponse.redirect(new URL("/login?error=OAuthConfiguration", req.url));
    }

    return NextAuth(req, context, buildAuthOptions());
}

export { handler as GET, handler as POST };
