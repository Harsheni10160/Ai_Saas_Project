import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { Role } from "@prisma/client";
import { nanoid } from "nanoid";

export const dynamic = "force-dynamic";

// Create a workspace invite
export async function POST(
    req: Request,
    { params }: { params: { workspaceId: string } }
) {
    try {
        const session = await getServerSession(authOptions);

        if (!session?.user?.id) {
            return new NextResponse("Unauthorized", { status: 401 });
        }

        const { workspaceId } = params;
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const rawEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const assignedRole = body.role === Role.ADMIN ? Role.ADMIN : Role.MEMBER;

        if (!rawEmail) {
            return new NextResponse("Email is required", { status: 400 });
        }

        // Verify current user has permission to invite (OWNER or ADMIN)
        const member = await prisma.workspaceMember.findUnique({
            where: {
                userId_workspaceId: {
                    userId: session.user.id,
                    workspaceId,
                },
            },
        });

        if (!member || (member.role !== Role.OWNER && member.role !== Role.ADMIN)) {
            return new NextResponse("Forbidden", { status: 403 });
        }

        // Create the invite
        const invite = await prisma.invite.upsert({
            where: {
                email_workspaceId: {
                    email: rawEmail,
                    workspaceId,
                },
            },
            update: {
                role: assignedRole,
                token: nanoid(32),
                expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
            },
            create: {
                email: rawEmail,
                workspaceId,
                role: assignedRole,
                token: nanoid(32),
                expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            },
        });

        const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "";
        const inviteUrl = `${baseUrl}/invite?token=${invite.token}`;

        return NextResponse.json({ invite, inviteUrl });
    } catch (error) {
        console.error("[WORKSPACE_INVITES_POST]", error);
        return new NextResponse("Internal Error", { status: 500 });
    }
}
