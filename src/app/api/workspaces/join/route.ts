import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { prisma } from "@/lib/prisma";
import { authOptions } from "@/lib/auth";

export async function POST(req: Request) {
    try {
        const session = await getServerSession(authOptions);

        if (!session?.user?.id) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const token = typeof body.token === "string" ? body.token.trim() : "";

        if (!token) {
            return NextResponse.json(
                { error: "A valid invitation token is required to join a workspace" },
                { status: 403 }
            );
        }

        const invite = await prisma.invite.findUnique({
            where: { token },
            include: { workspace: { select: { id: true, name: true } } },
        });

        if (!invite) {
            return NextResponse.json({ error: "Invalid invite token" }, { status: 404 });
        }

        if (new Date() > invite.expires) {
            return NextResponse.json({ error: "Invite has expired" }, { status: 400 });
        }

        const userEmail = session.user.email?.trim().toLowerCase();
        if (!userEmail || userEmail !== invite.email.trim().toLowerCase()) {
            return NextResponse.json(
                { error: "This invite was sent to a different email address" },
                { status: 403 }
            );
        }

        const existingMember = await prisma.workspaceMember.findUnique({
            where: {
                userId_workspaceId: {
                    userId: session.user.id,
                    workspaceId: invite.workspaceId,
                },
            },
        });

        if (existingMember) {
            await prisma.invite.delete({ where: { id: invite.id } }).catch(() => {});
            return NextResponse.json(
                {
                    message: "Already a member of this workspace",
                    workspaceId: invite.workspaceId,
                    workspaceName: invite.workspace.name,
                },
                { status: 200 }
            );
        }

        const assignedRole = invite.role === "ADMIN" ? "ADMIN" : "MEMBER";

        await prisma.$transaction([
            prisma.workspaceMember.create({
                data: {
                    userId: session.user.id,
                    workspaceId: invite.workspaceId,
                    role: assignedRole,
                },
            }),
            prisma.invite.delete({
                where: { id: invite.id },
            }),
        ]);

        return NextResponse.json(
            {
                message: "Joined workspace successfully",
                workspaceId: invite.workspaceId,
                workspaceName: invite.workspace.name,
            },
            { status: 200 }
        );
    } catch (error) {
        console.error("[WORKSPACE_JOIN]", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
