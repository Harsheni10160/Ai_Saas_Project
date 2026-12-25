function normalizeOrigin(value: string | undefined | null): string | null {
    if (!value) return null;
    try {
        const parsed = new URL(value.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return null;
        }
        return parsed.origin;
    } catch {
        return null;
    }
}

export function getAppAllowedOrigins(requestOrigin?: string | null): Set<string> {
    const origins = new Set<string>();
    const candidates = [
        requestOrigin,
        process.env.NEXT_PUBLIC_APP_URL,
        process.env.NEXTAUTH_URL,
    ];
    for (const candidate of candidates) {
        const normalized = normalizeOrigin(candidate);
        if (normalized) origins.add(normalized);
    }
    return origins;
}

export function resolveInternalCorsOrigin(
    originHeader: string | null,
    requestOrigin?: string | null
): string | null {
    const normalized = normalizeOrigin(originHeader);
    if (!normalized) return null;
    const allowed = getAppAllowedOrigins(requestOrigin);
    return allowed.has(normalized) ? normalized : null;
}

export function resolveWidgetCorsOrigin(
    originHeader: string | null,
    requestOrigin?: string | null
): string | null {
    const normalized = normalizeOrigin(originHeader);
    if (!normalized) return null;

    const configuredRaw = process.env.WIDGET_ALLOWED_ORIGINS?.trim();
    if (!configuredRaw) {
        // Multi-tenant embed widget: allow explicit http(s) origin reflection without wildcard '*'
        return normalized;
    }

    const allowlist = getAppAllowedOrigins(requestOrigin);
    for (const entry of configuredRaw.split(",")) {
        const entryOrigin = normalizeOrigin(entry);
        if (entryOrigin) allowlist.add(entryOrigin);
    }

    return allowlist.has(normalized) ? normalized : null;
}

export function getWidgetCorsHeaders(
    req: Request,
    methods: string = "POST, OPTIONS"
): Record<string, string> {
    const originHeader = req.headers.get("origin");
    let requestOrigin: string | null = null;
    try {
        requestOrigin = new URL(req.url).origin;
    } catch {
        requestOrigin = null;
    }

    const allowedOrigin = resolveWidgetCorsOrigin(originHeader, requestOrigin);
    const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": methods,
        "Access-Control-Allow-Headers": "Content-Type",
        Vary: "Origin",
    };

    if (allowedOrigin) {
        headers["Access-Control-Allow-Origin"] = allowedOrigin;
    }

    return headers;
}
