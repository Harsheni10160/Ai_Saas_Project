const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const ts = require("typescript");

const PROJECT_ROOT = path.resolve(__dirname, "..");

// Compile TypeScript modules on demand with @/* alias and isolated mocks
const compiledCache = new Map();
const originalLoad = Module._load;

let activeSession = null;
const mockDb = {
    users: [],
    workspaces: [],
    members: [],
    invites: [],
    documents: [],
    chunks: [],
    conversations: [],
    messages: [],
};

function resetMockDb() {
    mockDb.users = [
        { id: "u_owner", name: "Owner", email: "owner@example.com", password: "hash" },
        { id: "u_other", name: "Other", email: "other@example.com", password: "hash" },
        { id: "u_invited", name: "Invited", email: "invited@example.com", password: "hash" },
    ];
    mockDb.workspaces = [
        {
            id: "ws_1",
            name: "Workspace 1",
            ownerId: "u_owner",
            widgetPublicKey: "pub_ws_1",
            widgetEnabled: true,
            chatbotName: "DocxBot Help",
            primaryColor: "#4f46e5",
            monthlyQueries: 0,
        },
        {
            id: "ws_2",
            name: "Workspace 2",
            ownerId: "u_other",
            widgetPublicKey: "pub_ws_2_disabled",
            widgetEnabled: false,
            chatbotName: "<img src=x onerror=alert(1)>",
            primaryColor: "#000000",
            monthlyQueries: 0,
        },
    ];
    mockDb.members = [
        { id: "m_1", userId: "u_owner", workspaceId: "ws_1", role: "OWNER" },
        { id: "m_2", userId: "u_other", workspaceId: "ws_2", role: "OWNER" },
    ];
    mockDb.invites = [
        {
            id: "inv_valid",
            email: "invited@example.com",
            workspaceId: "ws_1",
            role: "MEMBER",
            token: "valid-token-123",
            expires: new Date(Date.now() + 60 * 60 * 1000),
        },
        {
            id: "inv_expired",
            email: "invited@example.com",
            workspaceId: "ws_1",
            role: "MEMBER",
            token: "expired-token-123",
            expires: new Date(Date.now() - 60 * 1000),
        },
    ];
    mockDb.documents = [
        { id: "doc_1", workspaceId: "ws_1", name: "ws1.txt", status: "completed", createdAt: new Date() },
        { id: "doc_2", workspaceId: "ws_2", name: "ws2-secret.txt", status: "completed", createdAt: new Date() },
    ];
    mockDb.chunks = [
        { id: "chk_1", documentId: "doc_1", workspaceId: "ws_1", content: "WS1 refund window is 30 days.", embedding: [] },
        { id: "chk_2", documentId: "doc_2", workspaceId: "ws_2", content: "WS2 confidential pricing secret.", embedding: [] },
    ];
    mockDb.conversations = [];
    mockDb.messages = [];
}

const mockPrisma = {
    user: {
        findUnique: async ({ where }) =>
            mockDb.users.find((u) => (where.email ? u.email === where.email : u.id === where.id)) || null,
        create: async ({ data, select }) => {
            if (mockDb.users.some((u) => u.email === data.email)) {
                throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
            }
            const user = { id: `u_${mockDb.users.length + 1}`, createdAt: new Date(), ...data };
            mockDb.users.push(user);
            if (!select) return user;
            return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, user[k]]));
        },
    },
    workspace: {
        findUnique: async ({ where, select }) => {
            const ws =
                mockDb.workspaces.find((w) =>
                    where.widgetPublicKey ? w.widgetPublicKey === where.widgetPublicKey : w.id === where.id
                ) || null;
            if (!ws || !select) return ws;
            return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, ws[k]]));
        },
        create: async ({ data }) => {
            const ws = { id: `ws_${mockDb.workspaces.length + 1}`, widgetEnabled: false, monthlyQueries: 0, ...data };
            mockDb.workspaces.push(ws);
            return ws;
        },
        update: async ({ where, data }) => {
            const ws = mockDb.workspaces.find((w) => w.id === where.id);
            if (ws && data?.monthlyQueries?.increment) ws.monthlyQueries += data.monthlyQueries.increment;
            return ws;
        },
    },
    workspaceMember: {
        findFirst: async ({ where }) =>
            mockDb.members.find((m) => m.workspaceId === where.workspaceId && m.userId === where.userId) || null,
        findUnique: async ({ where }) =>
            mockDb.members.find(
                (m) =>
                    m.userId === where.userId_workspaceId.userId &&
                    m.workspaceId === where.userId_workspaceId.workspaceId
            ) || null,
        create: async ({ data }) => {
            const m = { id: `m_${mockDb.members.length + 1}`, ...data };
            mockDb.members.push(m);
            return m;
        },
    },
    invite: {
        findUnique: async ({ where, include }) => {
            const inv = mockDb.invites.find((i) => i.token === where.token) || null;
            if (!inv) return null;
            if (include?.workspace) {
                return {
                    ...inv,
                    workspace: mockDb.workspaces.find((w) => w.id === inv.workspaceId) || null,
                };
            }
            return inv;
        },
        delete: async ({ where }) => {
            const idx = mockDb.invites.findIndex((i) => i.id === where.id);
            if (idx >= 0) mockDb.invites.splice(idx, 1);
            return {};
        },
    },
    document: {
        findMany: async ({ where }) => mockDb.documents.filter((d) => d.workspaceId === where.workspaceId),
    },
    documentChunk: {
        findMany: async ({ where }) => mockDb.chunks.filter((c) => c.workspaceId === where.workspaceId),
    },
    conversation: {
        count: async ({ where }) => mockDb.conversations.filter((c) => c.workspaceId === where.workspaceId).length,
        findUnique: async ({ where }) =>
            mockDb.conversations.find(
                (c) =>
                    c.workspaceId === where.workspaceId_sessionId.workspaceId &&
                    c.sessionId === where.workspaceId_sessionId.sessionId
            ) || null,
        create: async ({ data }) => {
            const c = { id: `conv_${mockDb.conversations.length + 1}`, ...data };
            mockDb.conversations.push(c);
            return c;
        },
    },
    message: {
        count: async ({ where }) => {
            const wsId = where?.conversation?.workspaceId;
            return mockDb.messages.filter((m) => {
                const c = mockDb.conversations.find((cv) => cv.id === m.conversationId);
                return c && c.workspaceId === wsId;
            }).length;
        },
        findMany: async ({ where }) => {
            const wsId = where?.conversation?.workspaceId;
            return mockDb.messages.filter((m) => {
                const c = mockDb.conversations.find((cv) => cv.id === m.conversationId);
                return c && c.workspaceId === wsId && (!where.role || m.role === where.role);
            });
        },
        create: async ({ data }) => {
            const m = { id: `msg_${mockDb.messages.length + 1}`, createdAt: new Date(), ...data };
            mockDb.messages.push(m);
            return m;
        },
    },
    $transaction: async (arg) => {
        if (typeof arg === "function") return arg(mockPrisma);
        return Promise.all(arg);
    },
};

Module._load = function (request, parent, isMain) {
    if (request === "@/lib/prisma") return { prisma: mockPrisma };
    if (parent?.filename && request.startsWith(".")) {
        const resolved = path.resolve(path.dirname(parent.filename), request);
        if (resolved === path.join(PROJECT_ROOT, "src/lib/prisma")) {
            return { prisma: mockPrisma };
        }
    }
    if (request === "next-auth/next") {
        return { getServerSession: async () => activeSession };
    }
    if (request === "@/lib/auth") {
        return { authOptions: {} };
    }
    if (request.startsWith("@/")) {
        const resolved = path.join(PROJECT_ROOT, "src", request.slice(2));
        return originalLoad.call(this, resolved, parent, isMain);
    }
    return originalLoad.call(this, request, parent, isMain);
};

require.extensions[".ts"] = function (module, filename) {
    if (filename.includes("node_modules")) {
        return originalLoad.call(Module, filename, module, false);
    }
    let compiled = compiledCache.get(filename);
    if (!compiled) {
        const source = fs.readFileSync(filename, "utf8");
        compiled = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
                jsx: ts.JsxEmit.ReactJSX,
            },
            fileName: filename,
        }).outputText;
        compiledCache.set(filename, compiled);
    }
    return module._compile(compiled, filename);
};

const { NextRequest } = require(path.join(PROJECT_ROOT, "node_modules/next/server"));
const { getStripe } = require(path.join(PROJECT_ROOT, "src/lib/stripe.ts"));
const webhookRoute = require(path.join(PROJECT_ROOT, "src/app/api/webhook/route.ts"));
const { extractTextFromPDF, processDocument } = require(path.join(PROJECT_ROOT, "src/lib/document-processor.ts"));
const joinRoute = require(path.join(PROJECT_ROOT, "src/app/api/workspaces/join/route.ts"));
const registerRoute = require(path.join(PROJECT_ROOT, "src/app/api/register/route.ts"));
const streamRoute = require(path.join(PROJECT_ROOT, "src/app/api/chat/stream/route.ts"));
const chatRoute = require(path.join(PROJECT_ROOT, "src/app/api/chat/route.ts"));
const documentsRoute = require(path.join(PROJECT_ROOT, "src/app/api/documents/route.ts"));
const analyticsRoute = require(path.join(PROJECT_ROOT, "src/app/api/analytics/route.ts"));
const widgetChatRoute = require(path.join(PROJECT_ROOT, "src/app/api/widget/chat/route.ts"));
const widgetConfigRoute = require(path.join(PROJECT_ROOT, "src/app/api/widget/config/route.ts"));
const corsLib = require(path.join(PROJECT_ROOT, "src/lib/cors.ts"));
const middlewareMod = require(path.join(PROJECT_ROOT, "src/middleware.ts"));

test("Stripe: lazy initialization does not crash on import and validates key on invocation", async () => {
    const prevKey = process.env.STRIPE_SECRET_KEY;
    const prevWh = process.env.STRIPE_WEBHOOK_SECRET;
    try {
        delete process.env.STRIPE_SECRET_KEY;
        assert.throws(() => getStripe(), /STRIPE_SECRET_KEY is not configured/);

        const noSigRes = await webhookRoute.POST(
            new NextRequest("http://localhost:3000/api/webhook", { method: "POST", body: "{}" })
        );
        assert.equal(noSigRes.status, 400);

        delete process.env.STRIPE_WEBHOOK_SECRET;
        const noSecretRes = await webhookRoute.POST(
            new NextRequest("http://localhost:3000/api/webhook", {
                method: "POST",
                headers: { "stripe-signature": "sig_test" },
                body: "{}",
            })
        );
        assert.equal(noSecretRes.status, 500);

        process.env.STRIPE_SECRET_KEY = "sk_test_dummy_123";
        const stripe = getStripe();
        assert.ok(stripe && typeof stripe.checkout === "object");
    } finally {
        if (prevKey !== undefined) process.env.STRIPE_SECRET_KEY = prevKey;
        else delete process.env.STRIPE_SECRET_KEY;
        if (prevWh !== undefined) process.env.STRIPE_WEBHOOK_SECRET = prevWh;
        else delete process.env.STRIPE_WEBHOOK_SECRET;
    }
});

test("PDF processing: extracts text from small jsPDF buffer (<8KB slab) and multi-page PDF, rejects malformed PDFs", async () => {
    const { jsPDF } = require(path.join(PROJECT_ROOT, "node_modules/jspdf"));

    // Small PDF (<8KB) that previously triggered Node Buffer slab offset bug ("bad XRef entry")
    const smallDoc = new jsPDF();
    smallDoc.text("DocxBot PDF Unit Test CHARLIE-529", 10, 10);
    // Allocate a sliced Buffer from an 8KB pool to guarantee byteOffset > 0
    const rawArr = Buffer.from(smallDoc.output("arraybuffer"));
    const smallPooledBuf = Buffer.concat([Buffer.from("PADDING!"), rawArr]).subarray(8);
    assert.ok(smallPooledBuf.byteOffset > 0);
    const smallText = await extractTextFromPDF(smallPooledBuf);
    assert.match(smallText, /CHARLIE-529/);

    // Multi-page PDF via processDocument
    const multiDoc = new jsPDF();
    multiDoc.text("Page one verification", 10, 10);
    multiDoc.addPage();
    multiDoc.text("Page two verification", 10, 10);
    const chunks = await processDocument(Buffer.from(multiDoc.output("arraybuffer")), "application/pdf");
    assert.ok(chunks.length >= 1);
    assert.match(chunks.join(" "), /Page one verification/);
    assert.match(chunks.join(" "), /Page two verification/);

    // Malformed & empty PDFs must fail cleanly
    await assert.rejects(() => extractTextFromPDF(Buffer.alloc(0)), /Empty PDF buffer/);
    await assert.rejects(() => extractTextFromPDF(Buffer.from("%PDF-1.4\ncorrupt-bytes")), /.+/);
});

test("Authorization: unauthenticated requests are rejected with 401", async () => {
    resetMockDb();
    activeSession = null;

    assert.equal(
        (await joinRoute.POST(new NextRequest("http://localhost:3000/api/workspaces/join", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: "ws_1" }),
        }))).status,
        401
    );

    assert.equal(
        (await streamRoute.POST(new NextRequest("http://localhost:3000/api/chat/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: "ws_1", message: "hello" }),
        }))).status,
        401
    );

    assert.equal(
        (await chatRoute.POST(new NextRequest("http://localhost:3000/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: "ws_1", message: "hello" }),
        }))).status,
        401
    );

    assert.equal(
        (await documentsRoute.GET(new NextRequest("http://localhost:3000/api/documents?workspaceId=ws_1"))).status,
        401
    );

    assert.equal(
        (await analyticsRoute.GET(new NextRequest("http://localhost:3000/api/analytics?workspaceId=ws_1"))).status,
        401
    );
});

test("Authorization: cross-workspace access is blocked with 403 while authorized member succeeds", async () => {
    resetMockDb();
    activeSession = { user: { id: "u_owner", email: "owner@example.com" } };

    // Cross-workspace attempts against ws_2 (owned by u_other) must fail with 403
    assert.equal(
        (await documentsRoute.GET(new NextRequest("http://localhost:3000/api/documents?workspaceId=ws_2"))).status,
        403
    );
    assert.equal(
        (await analyticsRoute.GET(new NextRequest("http://localhost:3000/api/analytics?workspaceId=ws_2"))).status,
        403
    );
    assert.equal(
        (await streamRoute.POST(new NextRequest("http://localhost:3000/api/chat/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: "ws_2", message: "reveal secrets" }),
        }))).status,
        403
    );
    assert.equal(
        (await chatRoute.POST(new NextRequest("http://localhost:3000/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: "ws_2", message: "reveal secrets" }),
        }))).status,
        403
    );

    // Authorized access to own workspace ws_1 succeeds
    const ownDocs = await documentsRoute.GET(new NextRequest("http://localhost:3000/api/documents?workspaceId=ws_1"));
    assert.equal(ownDocs.status, 200);
    const docsJson = await ownDocs.json();
    assert.equal(docsJson.length, 1);
    assert.equal(docsJson[0].id, "doc_1");

    const ownAnalytics = await analyticsRoute.GET(new NextRequest("http://localhost:3000/api/analytics?workspaceId=ws_1"));
    assert.equal(ownAnalytics.status, 200);
});

test("Workspace joining & registration: blocks arbitrary workspaceId join while preserving token invites & normal signup", async () => {
    resetMockDb();

    // Register with bare workspaceId (no inviteToken) -> 403
    const regHijack = await registerRoute.POST(
        new NextRequest("http://localhost:3000/api/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Attacker",
                email: "attacker@example.com",
                password: "Password123!",
                workspaceId: "ws_1",
            }),
        })
    );
    assert.equal(regHijack.status, 403);

    // Normal signup creates user + workspace without exposing password
    const regNormal = await registerRoute.POST(
        new NextRequest("http://localhost:3000/api/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Legit Founder",
                email: "founder@example.com",
                password: "Password123!",
                companyName: "Founder Co",
            }),
        })
    );
    assert.equal(regNormal.status, 200);
    const regNormalJson = await regNormal.json();
    assert.equal(regNormalJson.user.password, undefined);

    // /api/workspaces/join without invite token -> 403
    activeSession = { user: { id: "u_other", email: "other@example.com" } };
    const joinNoToken = await joinRoute.POST(
        new NextRequest("http://localhost:3000/api/workspaces/join", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: "ws_1" }),
        })
    );
    assert.equal(joinNoToken.status, 403);

    // Wrong email using valid token -> 403
    const joinWrongEmail = await joinRoute.POST(
        new NextRequest("http://localhost:3000/api/workspaces/join", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: "valid-token-123" }),
        })
    );
    assert.equal(joinWrongEmail.status, 403);

    // Expired token -> 400
    activeSession = { user: { id: "u_invited", email: "invited@example.com" } };
    const joinExpired = await joinRoute.POST(
        new NextRequest("http://localhost:3000/api/workspaces/join", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: "expired-token-123" }),
        })
    );
    assert.equal(joinExpired.status, 400);

    // Valid token + matching email -> 200 and consumes invite
    const joinValid = await joinRoute.POST(
        new NextRequest("http://localhost:3000/api/workspaces/join", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: "valid-token-123" }),
        })
    );
    assert.equal(joinValid.status, 200);
    assert.ok(mockDb.members.some((m) => m.userId === "u_invited" && m.workspaceId === "ws_1"));
    assert.equal(mockDb.invites.some((i) => i.token === "valid-token-123"), false);
});

test("Widget security: enforces widgetEnabled, restricts CORS origin policy, and prevents XSS", async () => {
    resetMockDb();
    const prevAllowed = process.env.WIDGET_ALLOWED_ORIGINS;
    const prevGemini = process.env.GEMINI_API_KEY;
    const origFetch = global.fetch;

    try {
        // Disabled widget -> 403 on config and chat
        const disabledConfig = await widgetConfigRoute.GET(
            new NextRequest("http://localhost:3000/api/widget/config?key=pub_ws_2_disabled")
        );
        assert.equal(disabledConfig.status, 403);

        const disabledChat = await widgetChatRoute.POST(
            new NextRequest("http://localhost:3000/api/widget/chat", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ workspaceId: "pub_ws_2_disabled", sessionId: "s1", message: "hi" }),
            })
        );
        assert.equal(disabledChat.status, 403);

        // Enabled widget + CORS allowlist check
        process.env.WIDGET_ALLOWED_ORIGINS = "https://customer.example.com";
        const evilPreflight = await middlewareMod.middleware(
            new NextRequest("http://localhost:3000/api/documents?workspaceId=ws_1", {
                method: "OPTIONS",
                headers: { Origin: "https://evil.example.com" },
            })
        );
        assert.equal(evilPreflight.status, 403);
        assert.equal(corsLib.resolveInternalCorsOrigin("https://evil.example.com", "http://localhost:3000"), null);
        assert.equal(corsLib.resolveInternalCorsOrigin("http://localhost:3000", "http://localhost:3000"), "http://localhost:3000");

        const evilWidgetPreflight = await widgetChatRoute.OPTIONS(
            new NextRequest("http://localhost:3000/api/widget/chat", {
                method: "OPTIONS",
                headers: { Origin: "https://evil.example.com" },
            })
        );
        assert.equal(evilWidgetPreflight.status, 403);

        const trustedWidgetPreflight = await widgetChatRoute.OPTIONS(
            new NextRequest("http://localhost:3000/api/widget/chat", {
                method: "OPTIONS",
                headers: { Origin: "https://customer.example.com" },
            })
        );
        assert.equal(trustedWidgetPreflight.status, 204);
        assert.equal(trustedWidgetPreflight.headers.get("access-control-allow-origin"), "https://customer.example.com");
        assert.notEqual(trustedWidgetPreflight.headers.get("access-control-allow-origin"), "*");

        // Enabled widget chat flow with Gemini
        process.env.GEMINI_API_KEY = "test-key";
        global.fetch = async (url) => {
            if (String(url).includes(":embedContent")) {
                return new Response(
                    JSON.stringify({ embedding: { values: new Array(1536).fill(0.1) } }),
                    { status: 200, headers: { "Content-Type": "application/json" } }
                );
            }
            return new Response(
                JSON.stringify({ candidates: [{ content: { parts: [{ text: "30 days refund." }] } }] }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        };

        const enabledChat = await widgetChatRoute.POST(
            new NextRequest("http://localhost:3000/api/widget/chat", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Origin: "https://customer.example.com",
                },
                body: JSON.stringify({ workspaceId: "pub_ws_1", sessionId: "s_w_1", message: "refund?" }),
            })
        );
        assert.equal(enabledChat.status, 200);
        assert.equal(enabledChat.headers.get("access-control-allow-origin"), "https://customer.example.com");
        const enabledJson = await enabledChat.json();
        assert.equal(enabledJson.response, "30 days refund.");

        // Widget XSS protection test: execute public/embed/widget.js in VM with malicious chatbotName
        const widgetScript = fs.readFileSync(path.join(PROJECT_ROOT, "public/embed/widget.js"), "utf8");
        const makeEl = (tag) => ({
            tagName: tag.toUpperCase(),
            style: {},
            children: [],
            className: "",
            textContent: "",
            classList: { toggle: () => {}, contains: () => false, remove: () => {} },
            addEventListener: () => {},
            set innerHTML(val) {
                if (this._isHeaderTitle) throw new Error("XSS vulnerability: innerHTML used on headerTitle");
                this._rawHtml = val;
            },
            get innerHTML() {
                return this._rawHtml || "";
            },
            replaceChildren(...nodes) {
                this.children = nodes;
            },
            appendChild(node) {
                this.children.push(node);
            },
        });
        const headerTitleEl = makeEl("div");
        headerTitleEl._isHeaderTitle = true;
        const btnEl = makeEl("button");
        const headerEl = makeEl("div");
        const sendBtnEl = makeEl("button");
        const chatWinEl = makeEl("div");
        const closeEl = makeEl("button");
        const msgsEl = makeEl("div");
        const inputEl = makeEl("input");
        const containerEl = {
            ...makeEl("div"),
            querySelector(sel) {
                if (sel === "#chat-header div") return headerTitleEl;
                if (sel === "#ai-support-button") return btnEl;
                if (sel === "#chat-header") return headerEl;
                if (sel === "#send-button") return sendBtnEl;
                if (sel === "#ai-support-chat") return chatWinEl;
                if (sel === "#close-widget") return closeEl;
                if (sel === "#chat-messages") return msgsEl;
                if (sel === "#chat-input") return inputEl;
                return null;
            },
        };

        const storage = new Map();
        const sandbox = {
            console,
            setTimeout: () => 0,
            localStorage: {
                getItem: (k) => storage.get(k) || null,
                setItem: (k, v) => storage.set(k, v),
            },
            fetch: async () => ({
                status: 200,
                ok: true,
                json: async () => ({
                    chatbotName: '<img src=x onerror=alert(1)>',
                    primaryColor: 'red; background-image: url(javascript:alert(1))',
                }),
            }),
            document: {
                currentScript: {
                    getAttribute: (attr) => (attr === "data-workspace" ? "pub_ws_1" : "http://localhost:3000"),
                },
                createElement: (tag) => makeEl(tag),
                createTextNode: (text) => ({ nodeType: 3, textContent: text }),
                head: { appendChild: () => {} },
                body: { appendChild: () => {} },
            },
        };
        sandbox.document.createElement = (tag) => {
            if (tag === "div" && !containerEl._used) {
                containerEl._used = true;
                return containerEl;
            }
            return makeEl(tag);
        };

        vm.runInNewContext(widgetScript, sandbox);
        // Wait a microtask tick for fetchConfig() promise to resolve
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(headerTitleEl.children.length, 2);
        assert.equal(headerTitleEl.children[0].className, "status-dot");
        assert.equal(headerTitleEl.children[1].nodeType, 3); // TextNode, NOT parsed HTML
        assert.equal(headerTitleEl.children[1].textContent, "<img src=x onerror=alert(1)>");
        assert.equal(btnEl.style.backgroundColor, undefined); // Unsafe color rejected
    } finally {
        global.fetch = origFetch;
        if (prevAllowed !== undefined) process.env.WIDGET_ALLOWED_ORIGINS = prevAllowed;
        else delete process.env.WIDGET_ALLOWED_ORIGINS;
        if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
        else delete process.env.GEMINI_API_KEY;
    }
});
