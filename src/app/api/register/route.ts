import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import bcrypt from "bcrypt";

export async function POST(req: Request) {
    try {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const email = typeof body.email === "string" ? body.email : "";
        const password = typeof body.password === "string" ? body.password : "";
        const name = typeof body.name === "string" ? body.name.trim() : undefined;
        const companyName = typeof body.companyName === "string" ? body.companyName.trim() : "";
        const inviteToken = typeof body.inviteToken === "string" ? body.inviteToken.trim() : "";
        const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";

        if (workspaceId && !inviteToken) {
            return new NextResponse(
                "An invitation token is required to join an existing workspace",
                { status: 403 }
            );
        }

        if (!email.trim() || !password || (!companyName && !inviteToken)) {
            return new NextResponse("Missing fields", { status: 400 });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const existingUser = await prisma.user.findUnique({
            where: { email: normalizedEmail },
            select: { id: true },
        });

        if (existingUser) {
            return new NextResponse("An account with this email already exists", { status: 409 });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        const result = await prisma.$transaction(async (tx) => {
            let invite: { id: string; workspaceId: string; email: string; role: string; expires: Date } | null =
                null;

            if (inviteToken) {
                invite = await tx.invite.findUnique({
                    where: { token: inviteToken },
                });

                if (!invite) {
                    throw Object.assign(new Error("Invalid invite token"), { status: 404 });
                }

                if (new Date() > invite.expires) {
                    throw Object.assign(new Error("Invite has expired"), { status: 400 });
                }

                if (invite.email.trim().toLowerCase() !== normalizedEmail) {
                    throw Object.assign(
                        new Error("This invite was sent to a different email address"),
                        { status: 403 }
                    );
                }
            }

            // 1. Create User
            const user = await tx.user.create({
                data: {
                    email: normalizedEmail,
                    name,
                    password: hashedPassword,
                },
                select: {
                    id: true,
                    name: true,
                    email: true,
                    createdAt: true,
                },
            });

            let workspace;

            if (invite) {
                workspace = await tx.workspace.findUnique({
                    where: { id: invite.workspaceId },
                });

                if (!workspace) {
                    throw Object.assign(new Error("Target workspace not found"), { status: 404 });
                }

                const assignedRole = invite.role === "ADMIN" ? "ADMIN" : "MEMBER";
                await tx.workspaceMember.create({
                    data: {
                        userId: user.id,
                        workspaceId: workspace.id,
                        role: assignedRole,
                    },
                });

                await tx.invite.delete({
                    where: { id: invite.id },
                });
            } else {
                // 2. Create New Workspace
                workspace = await tx.workspace.create({
                    data: {
                        name: companyName,
                        ownerId: user.id,
                    },
                });

                // 3. Create Membership as OWNER
                await tx.workspaceMember.create({
                    data: {
                        userId: user.id,
                        workspaceId: workspace.id,
                        role: "OWNER",
                    },
                });
            }

            return { user, workspace };
        });

        return NextResponse.json(result);
    } catch (error: unknown) {
        if (
            typeof error === "object" &&
            error !== null &&
            "status" in error &&
            typeof (error as { status?: unknown }).status === "number"
        ) {
            const status = (error as { status: number }).status;
            const message = error instanceof Error ? error.message : "Request rejected";
            return new NextResponse(message, { status });
        }

        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: string }).code === "P2002"
        ) {
            return new NextResponse("An account with this email already exists", { status: 409 });
        }
        console.error(
            "REGISTRATION_ERROR:",
            error instanceof Error ? error.message : String(error)
        );
        return new NextResponse("Internal Error", { status: 500 });
    }
}
