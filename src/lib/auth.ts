import { Account, NextAuthOptions } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcrypt";
import { sanitizeCallbackUrl } from "@/lib/auth-errors";

export class OAuthFlowError extends Error {
    code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "OAuthFlowError";
        this.code = code;
    }
}

export function isGoogleOAuthConfigured(): boolean {
    return Boolean(
        process.env.GOOGLE_CLIENT_ID?.trim() &&
            process.env.GOOGLE_CLIENT_SECRET?.trim()
    );
}

export function deriveDefaultWorkspaceName(
    name: string | null | undefined,
    email: string
): string {
    const cleanName = typeof name === "string" ? name.trim() : "";
    if (cleanName) {
        return `${cleanName}'s Workspace`;
    }
    const localPart = email.split("@")[0]?.trim();
    return localPart ? `${localPart}'s Workspace` : "My Workspace";
}

interface GoogleProvisionInput {
    email: string | null | undefined;
    emailVerified: boolean;
    name?: string | null;
    image?: string | null;
    account: Pick<
        Account,
        | "type"
        | "provider"
        | "providerAccountId"
        | "refresh_token"
        | "access_token"
        | "expires_at"
        | "token_type"
        | "scope"
        | "id_token"
        | "session_state"
    >;
}

function buildAccountTokenUpdate(account: GoogleProvisionInput["account"]) {
    const update: Record<string, unknown> = {};
    if (account.access_token !== undefined) update.access_token = account.access_token;
    if (account.expires_at !== undefined) update.expires_at = account.expires_at;
    if (account.token_type !== undefined) update.token_type = account.token_type;
    if (account.scope !== undefined) update.scope = account.scope;
    if (account.id_token !== undefined) update.id_token = account.id_token;
    if (account.session_state !== undefined) update.session_state = account.session_state;
    if (account.refresh_token !== undefined) update.refresh_token = account.refresh_token;
    return update;
}

function assertAccountDelegate(
    client: { account?: { findUnique?: unknown } } | null | undefined
): asserts client is { account: typeof prisma.account } {
    if (!client?.account || typeof client.account.findUnique !== "function") {
        throw new OAuthFlowError(
            "OAuthConfiguration",
            "Prisma Account model delegate is unavailable. Run `npx prisma generate` during build."
        );
    }
}

/**
 * Resolves an existing user/account or safely creates a new user + default personal workspace
 * after verifying that Google confirmed email ownership.
 */
export async function resolveOrProvisionGoogleUser(input: GoogleProvisionInput) {
    assertAccountDelegate(prisma);

    if (!input.emailVerified) {
        throw new OAuthFlowError(
            "EmailNotVerified",
            "Google account email must be verified"
        );
    }

    const normalizedEmail =
        typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
    const providerAccountId =
        typeof input.account?.providerAccountId === "string"
            ? input.account.providerAccountId.trim()
            : "";

    if (!normalizedEmail || !providerAccountId) {
        throw new OAuthFlowError(
            "OAuthCallback",
            "Missing verified email or Google account identifier"
        );
    }

    const cleanName =
        typeof input.name === "string" && input.name.trim() ? input.name.trim() : null;
    const cleanImage =
        typeof input.image === "string" && input.image.trim() ? input.image.trim() : null;

    const runProvisionTransaction = () =>
        prisma.$transaction(async (tx) => {
        assertAccountDelegate(tx);
        // 1. Existing linked Google Account
        const existingLinked = await tx.account.findUnique({
            where: {
                provider_providerAccountId: {
                    provider: "google",
                    providerAccountId,
                },
            },
            include: {
                user: true,
            },
        });

        if (existingLinked) {
            const tokenUpdate = buildAccountTokenUpdate(input.account);
            if (Object.keys(tokenUpdate).length > 0) {
                await tx.account.update({
                    where: { id: existingLinked.id },
                    data: tokenUpdate,
                });
            }

            const existingUser = existingLinked.user;
            const userUpdates: Record<string, unknown> = {};
            if (!existingUser.emailVerified) userUpdates.emailVerified = new Date();
            if (!existingUser.name && cleanName) userUpdates.name = cleanName;
            if (!existingUser.image && cleanImage) userUpdates.image = cleanImage;

            const updatedUser =
                Object.keys(userUpdates).length > 0
                    ? await tx.user.update({
                          where: { id: existingUser.id },
                          data: userUpdates,
                      })
                    : existingUser;

            // Ensure existing OAuth user has at least one workspace membership
            const membership = await tx.workspaceMember.findFirst({
                where: { userId: updatedUser.id },
                select: { id: true },
            });

            if (!membership) {
                const workspace = await tx.workspace.create({
                    data: {
                        name: deriveDefaultWorkspaceName(updatedUser.name, updatedUser.email),
                        ownerId: updatedUser.id,
                    },
                });
                await tx.workspaceMember.create({
                    data: {
                        userId: updatedUser.id,
                        workspaceId: workspace.id,
                        role: "OWNER",
                    },
                });
            }

            return {
                user: updatedUser,
                createdUser: false,
                linkedAccount: false,
            };
        }

        // 2. Existing User with matching verified email -> safely link Google account
        const existingUser = await tx.user.findUnique({
            where: { email: normalizedEmail },
        });

        if (existingUser) {
            const existingGoogleForUser = await tx.account.findFirst({
                where: {
                    userId: existingUser.id,
                    provider: "google",
                },
                select: { id: true, providerAccountId: true },
            });

            if (
                existingGoogleForUser &&
                existingGoogleForUser.providerAccountId !== providerAccountId
            ) {
                throw new OAuthFlowError(
                    "AccountConflict",
                    "Another Google account is already linked to this user"
                );
            }

            await tx.account.create({
                data: {
                    userId: existingUser.id,
                    type: input.account.type || "oauth",
                    provider: "google",
                    providerAccountId,
                    refresh_token: input.account.refresh_token ?? null,
                    access_token: input.account.access_token ?? null,
                    expires_at: input.account.expires_at ?? null,
                    token_type: input.account.token_type ?? null,
                    scope: input.account.scope ?? null,
                    id_token: input.account.id_token ?? null,
                    session_state: input.account.session_state ?? null,
                },
            });

            const updatedUser = await tx.user.update({
                where: { id: existingUser.id },
                data: {
                    emailVerified: existingUser.emailVerified ?? new Date(),
                    name: existingUser.name ?? cleanName,
                    image: existingUser.image ?? cleanImage,
                },
            });

            const membership = await tx.workspaceMember.findFirst({
                where: { userId: updatedUser.id },
                select: { id: true },
            });

            if (!membership) {
                const workspace = await tx.workspace.create({
                    data: {
                        name: deriveDefaultWorkspaceName(updatedUser.name, updatedUser.email),
                        ownerId: updatedUser.id,
                    },
                });
                await tx.workspaceMember.create({
                    data: {
                        userId: updatedUser.id,
                        workspaceId: workspace.id,
                        role: "OWNER",
                    },
                });
            }

            return {
                user: updatedUser,
                createdUser: false,
                linkedAccount: true,
            };
        }

        // 3. Brand-new Google user -> create User, linked Account, personal Workspace, and OWNER membership
        const createdUser = await tx.user.create({
            data: {
                email: normalizedEmail,
                name: cleanName,
                image: cleanImage,
                emailVerified: new Date(),
                password: null,
            },
        });

        await tx.account.create({
            data: {
                userId: createdUser.id,
                type: input.account.type || "oauth",
                provider: "google",
                providerAccountId,
                refresh_token: input.account.refresh_token ?? null,
                access_token: input.account.access_token ?? null,
                expires_at: input.account.expires_at ?? null,
                token_type: input.account.token_type ?? null,
                scope: input.account.scope ?? null,
                id_token: input.account.id_token ?? null,
                session_state: input.account.session_state ?? null,
            },
        });

        const workspace = await tx.workspace.create({
            data: {
                name: deriveDefaultWorkspaceName(createdUser.name, createdUser.email),
                ownerId: createdUser.id,
            },
        });

        await tx.workspaceMember.create({
            data: {
                userId: createdUser.id,
                workspaceId: workspace.id,
                role: "OWNER",
            },
        });

        return {
            user: createdUser,
            createdUser: true,
            linkedAccount: true,
        };
    });

    try {
        return await runProvisionTransaction();
    } catch (error: unknown) {
        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: string }).code === "P2002"
        ) {
            // Concurrent OAuth callback created the user/account milliseconds earlier; resolve once cleanly
            return await runProvisionTransaction();
        }
        throw error;
    }
}

export function buildAuthOptions(): NextAuthOptions {
    const providers: NextAuthOptions["providers"] = [
        CredentialsProvider({
            name: "credentials",
            credentials: {
                email: { label: "Email", type: "email" },
                password: { label: "Password", type: "password" },
            },
            async authorize(credentials) {
                const rawEmail =
                    typeof credentials?.email === "string" ? credentials.email.trim() : "";
                const rawPassword =
                    typeof credentials?.password === "string" ? credentials.password : "";

                if (!rawEmail || !rawPassword) {
                    throw new Error("Invalid credentials");
                }

                const normalizedEmail = rawEmail.toLowerCase();
                let user = await prisma.user.findUnique({
                    where: { email: normalizedEmail },
                });

                if (!user && rawEmail !== normalizedEmail) {
                    user = await prisma.user.findUnique({
                        where: { email: rawEmail },
                    });
                }

                if (!user || !user.password) {
                    throw new Error("Invalid credentials");
                }

                const isCorrectPassword = await bcrypt.compare(
                    rawPassword,
                    user.password
                );

                if (!isCorrectPassword) {
                    throw new Error("Invalid credentials");
                }

                return {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                };
            },
        }),
    ];

    if (isGoogleOAuthConfigured()) {
        providers.push(
            GoogleProvider({
                clientId: process.env.GOOGLE_CLIENT_ID!.trim(),
                clientSecret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
                authorization: {
                    params: {
                        prompt: "select_account",
                    },
                },
            })
        );
    }

    return {
        providers,
        pages: {
            signIn: "/login",
            error: "/login",
        },
        session: {
            strategy: "jwt",
        },
        callbacks: {
            async signIn({ user, account, profile }) {
                if (!account || account.provider === "credentials") {
                    return true;
                }

                if (account.provider === "google") {
                    try {
                        const googleProfile = profile as
                            | { email_verified?: unknown; email?: string; name?: string; picture?: string }
                            | undefined;
                        const emailVerified = googleProfile?.email_verified === true;
                        const resolved = await resolveOrProvisionGoogleUser({
                            email: user.email ?? googleProfile?.email,
                            emailVerified,
                            name: user.name ?? googleProfile?.name,
                            image: user.image ?? googleProfile?.picture,
                            account,
                        });

                        // Replace Google's external subject ID with internal PostgreSQL User ID
                        user.id = resolved.user.id;
                        user.email = resolved.user.email;
                        user.name = resolved.user.name;
                        user.image = resolved.user.image;
                        return true;
                    } catch (error) {
                        if (error instanceof OAuthFlowError) {
                            console.warn("GOOGLE_SIGNIN_REJECTED:", { code: error.code });
                            return `/login?error=${encodeURIComponent(error.code)}`;
                        }
                        console.error(
                            "GOOGLE_SIGNIN_ERROR:",
                            error instanceof Error ? error.message : String(error)
                        );
                        return "/login?error=OAuthCallback";
                    }
                }

                return false;
            },
            async jwt({ token, user, account }) {
                if (user) {
                    if (
                        account?.provider === "google" &&
                        account.providerAccountId &&
                        prisma.account &&
                        typeof prisma.account.findUnique === "function"
                    ) {
                        const linkedAccount = await prisma.account.findUnique({
                            where: {
                                provider_providerAccountId: {
                                    provider: "google",
                                    providerAccountId: account.providerAccountId,
                                },
                            },
                            select: { userId: true },
                        });
                        token.id = linkedAccount?.userId || user.id;
                    } else {
                        token.id = user.id;
                    }
                }
                return token;
            },
            async session({ session, token }) {
                if (session.user) {
                    session.user.id = (token.id as string) || (token.sub as string);
                }
                return session;
            },
            async redirect({ url, baseUrl }) {
                const safePath = sanitizeCallbackUrl(url, baseUrl);
                return `${baseUrl}${safePath}`;
            },
        },
        secret: process.env.NEXTAUTH_SECRET,
    };
}

export const authOptions: NextAuthOptions = buildAuthOptions();
