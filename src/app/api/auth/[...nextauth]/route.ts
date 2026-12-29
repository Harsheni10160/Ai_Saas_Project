import NextAuth from "next-auth";
import type { NextRequest } from "next/server";
import { buildAuthOptions } from "@/lib/auth";

export const dynamic = "force-dynamic";

async function handler(
    req: NextRequest,
    context: { params: { nextauth: string[] } }
) {
    return NextAuth(req, context, buildAuthOptions());
}

export { handler as GET, handler as POST };
