const AUTH_ERROR_MESSAGES: Record<string, string> = {
    AccessDenied: "Google sign-in was cancelled or access was denied.",
    EmailNotVerified:
        "Your Google email address is not verified. Please verify your email with Google before signing in.",
    AccountConflict:
        "This email address is already linked to a different Google account.",
    OAuthAccountNotLinked:
        "This email is already associated with a different sign-in method.",
    OAuthSignin:
        "Unable to start Google sign-in. Please verify your Google OAuth configuration and try again.",
    OAuthCallback:
        "Google authentication could not be completed. Please try again or verify your OAuth callback configuration.",
    OAuthCreateAccount:
        "Unable to create your account from Google sign-in. Please try again.",
    Callback:
        "Authentication callback failed. Please try again.",
    Configuration:
        "Google OAuth is not configured properly on the server.",
    OAuthConfiguration:
        "Google OAuth credentials are missing. Configure GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.",
    CredentialsSignin: "Invalid email or password.",
};

export function getAuthErrorMessage(errorCode: string | null | undefined): string | null {
    if (!errorCode) return null;
    const trimmed = errorCode.trim();
    if (!trimmed) return null;
    return AUTH_ERROR_MESSAGES[trimmed] || "Authentication failed. Please try again.";
}

export function sanitizeCallbackUrl(
    rawUrl: string | null | undefined,
    currentOrigin?: string
): string {
    if (!rawUrl || typeof rawUrl !== "string") {
        return "/dashboard";
    }

    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return "/dashboard";
    }

    // Allow relative paths (disallowing protocol-relative "//evil.com" or backslash tricks)
    if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) {
        return trimmed;
    }

    if (currentOrigin) {
        try {
            const parsed = new URL(trimmed);
            if (parsed.origin === currentOrigin) {
                return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/dashboard";
            }
        } catch {
            // Fall through to default safe route
        }
    }

    return "/dashboard";
}
