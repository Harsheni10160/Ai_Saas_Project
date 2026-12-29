"use client";

import { useRef, useState } from "react";
import { getProviders, signIn } from "next-auth/react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { getAuthErrorMessage } from "@/lib/auth-errors";

interface GoogleAuthButtonProps {
    callbackUrl?: string;
    disabled?: boolean;
    onLoadingChange?: (loading: boolean) => void;
    onError?: (message: string | null) => void;
    className?: string;
}

function GoogleLogo() {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="mr-2 h-4 w-4 shrink-0"
        >
            <path
                fill="#4285F4"
                d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
            />
            <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
            />
            <path
                fill="#FBBC05"
                d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
            />
            <path
                fill="#EA4335"
                d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
            />
        </svg>
    );
}

export function GoogleAuthButton({
    callbackUrl = "/dashboard",
    disabled = false,
    onLoadingChange,
    onError,
    className = "w-full h-11 bg-white hover:bg-zinc-50 border-zinc-200 text-zinc-900 font-medium",
}: GoogleAuthButtonProps) {
    const [loading, setLoading] = useState(false);
    const inFlightRef = useRef(false);

    const setBusy = (next: boolean) => {
        inFlightRef.current = next;
        setLoading(next);
        onLoadingChange?.(next);
    };

    const handleGoogleSignIn = async () => {
        if (disabled || inFlightRef.current) {
            return;
        }

        setBusy(true);
        onError?.(null);

        try {
            const providers = await getProviders();
            if (!providers?.google) {
                const msg =
                    getAuthErrorMessage("OAuthConfiguration") ||
                    "Google OAuth credentials are not configured.";
                onError?.(msg);
                toast.error(msg);
                setBusy(false);
                return;
            }

            const result = await signIn("google", { callbackUrl });
            if (result?.error) {
                const msg = getAuthErrorMessage(result.error) || "Google sign-in failed.";
                onError?.(msg);
                toast.error(msg);
                setBusy(false);
            }
        } catch (error) {
            console.error("GOOGLE_SIGNIN_CLIENT_ERROR:", error);
            const msg = "Unable to connect to Google authentication. Please try again.";
            onError?.(msg);
            toast.error(msg);
            setBusy(false);
        }
    };

    return (
        <Button
            type="button"
            variant="outline"
            disabled={disabled || loading}
            onClick={handleGoogleSignIn}
            aria-busy={loading}
            className={className}
        >
            {loading ? (
                <div
                    aria-hidden="true"
                    className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-zinc-600 border-t-transparent"
                />
            ) : (
                <GoogleLogo />
            )}
            {loading ? "Redirecting to Google..." : "Continue with Google"}
        </Button>
    );
}
