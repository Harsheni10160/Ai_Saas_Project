const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");

function resolveTsFile(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

const originalResolveFilename = Module._resolveFilename;
const originalTsExtension = require.extensions[".ts"];

function installTsRuntime() {
  require.extensions[".ts"] = function compileTs(mod, filename) {
    const source = fs.readFileSync(filename, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        resolveJsonModule: true,
      },
    });
    return mod._compile(outputText, filename);
  };

  Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (request.startsWith("@/")) {
      const target = resolveTsFile(path.join(ROOT, "src", request.slice(2)));
      if (target) {
        return target;
      }
    }
    if ((request.startsWith("./") || request.startsWith("../")) && parent?.filename) {
      const target = resolveTsFile(path.resolve(path.dirname(parent.filename), request));
      if (target) {
        return target;
      }
    }
    return originalResolveFilename.call(this, request, parent, isMain, options);
  };
}

function clearSrcRequireCache() {
  const srcPrefix = path.join(ROOT, "src") + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(srcPrefix)) {
      delete require.cache[key];
    }
  }
}

function loadWithMocks(relativePath, mocks = {}) {
  installTsRuntime();
  clearSrcRequireCache();
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    try {
      const resolved = Module._resolveFilename(request, parent, isMain);
      if (resolved === path.join(ROOT, "src", "lib", "prisma.ts") && mocks["@/lib/prisma"]) {
        return mocks["@/lib/prisma"];
      }
    } catch {
      // Ignore resolution errors and fall through to default loader
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(path.join(ROOT, relativePath));
  } finally {
    Module._load = originalLoad;
  }
}

test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  if (originalTsExtension) {
    require.extensions[".ts"] = originalTsExtension;
  } else {
    delete require.extensions[".ts"];
  }
  clearSrcRequireCache();
});

function makeFakeEmbedding(seed) {
  const vec = new Array(1536).fill(0);
  vec[seed % 1536] = 1;
  return vec;
}

function createMockFetch(capturedRequests, options = {}) {
  const docVec = options.docEmbedding || makeFakeEmbedding(1);
  const replyText = options.replyText || "Helpful test assistant reply.";

  return async function fakeFetch(url, init = {}) {
    const parsedUrl = String(url);
    const body = init.body ? JSON.parse(init.body) : {};
    capturedRequests.push({ url: parsedUrl, body });

    if (parsedUrl.includes(":embedContent")) {
      return new Response(
        JSON.stringify({
          embedding: {
            values: docVec,
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    if (parsedUrl.includes(":streamGenerateContent")) {
      const ssePayload = [
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: replyText }],
              },
            },
          ],
        })}\n\n`,
      ].join("");

      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    if (parsedUrl.includes(":generateContent")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: replyText }],
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    throw new Error(`Unexpected fetch URL in test: ${parsedUrl}`);
  };
}

function createHarnessState(config = {}) {
  const docs = config.documents ?? [
    {
      id: "doc-1",
      fileName: "company-handbook.txt",
      status: "completed",
    },
  ];
  const chunks = config.chunks ?? [
    {
      id: "chunk-overview",
      documentId: "doc-1",
      content:
        "Acme Logistics builds automated warehouse fulfillment software for retail brands. Services include inventory sync, order routing, and returns automation.",
      embedding: makeFakeEmbedding(1),
      createdAt: new Date("2026-01-01T00:00:00Z"),
      document: { fileName: "company-handbook.txt", status: "completed" },
    },
    {
      id: "chunk-policy",
      documentId: "doc-1",
      content:
        "Refund policy: customers may request a full refund within 45 days of purchase. Verification code: ALPHA-742.",
      embedding: makeFakeEmbedding(2),
      createdAt: new Date("2026-01-01T00:01:00Z"),
      document: { fileName: "company-handbook.txt", status: "completed" },
    },
  ];

  const savedMessages = [];
  const workspaceIncrements = [];
  const workspace = {
    id: "ws-test-1",
    name: config.workspaceName || "Acme Logistics",
    chatbotName: config.chatbotName || "Acme Support",
    widgetEnabled: config.widgetEnabled ?? true,
    widgetPrimaryColor: "#4F46E5",
    widgetGreeting: "Hi! How can I help?",
    documents: docs,
  };

  const prisma = {
    workspace: {
      findUnique: async ({ where, select }) => {
        if (where.id === workspace.id || where.widgetPublicKey === "pub_valid_key") {
          const out = {
            id: workspace.id,
            name: workspace.name,
            chatbotName: workspace.chatbotName,
            widgetEnabled: workspace.widgetEnabled,
            widgetPrimaryColor: workspace.widgetPrimaryColor,
            widgetGreeting: workspace.widgetGreeting,
            _count: { documents: docs.length },
          };
          if (select && !select._count) {
            return out;
          }
          return out;
        }
        return null;
      },
      update: async ({ where, data }) => {
        workspaceIncrements.push({ where, data });
        return workspace;
      },
    },
    workspaceMember: {
      findUnique: async ({ where }) => {
        if (
          where?.workspaceId_userId?.workspaceId === workspace.id &&
          where?.workspaceId_userId?.userId === "user-1"
        ) {
          return { id: "mem-1", workspaceId: workspace.id, userId: "user-1", role: "OWNER" };
        }
        return null;
      },
      findFirst: async ({ where }) => {
        if (where?.workspaceId === workspace.id && where?.userId === "user-1") {
          return { id: "mem-1", workspaceId: workspace.id, userId: "user-1", role: "OWNER" };
        }
        return null;
      },
    },
    document: {
      count: async ({ where }) => {
        if (where?.workspaceId !== workspace.id) return 0;
        if (where?.status) {
          return docs.filter((d) => d.status === where.status).length;
        }
        return docs.length;
      },
    },
    documentChunk: {
      findMany: async ({ where }) => {
        if (where?.workspaceId !== workspace.id) return [];
        return chunks;
      },
    },
    conversation: {
      findFirst: async () => null,
      findUnique: async () => null,
      create: async ({ data }) => ({
        id: "conv-1",
        workspaceId: data.workspaceId,
        sessionId: data.sessionId || "sess-1",
      }),
    },
    message: {
      create: async ({ data }) => {
        const record = { id: `msg-${savedMessages.length + 1}`, ...data };
        savedMessages.push(record);
        return record;
      },
      findMany: async () => [],
    },
  };

  return { prisma, savedMessages, workspaceIncrements, workspace };
}

test("conversational helpers detect greetings, overviews, and enrich follow-up queries", () => {
  const prompts = loadWithMocks("src/lib/prompts.ts");

  assert.equal(prompts.isPureConversationalQuery("hello"), true);
  assert.equal(prompts.isPureConversationalQuery("How are you?"), true);
  assert.equal(prompts.isPureConversationalQuery("What can you help me with?"), true);
  assert.equal(prompts.isPureConversationalQuery("What is the refund policy?"), false);

  assert.equal(prompts.isOverviewQuery("can you tell me about this company?"), true);
  assert.equal(prompts.isOverviewQuery("What does this company do?"), true);
  assert.equal(prompts.isOverviewQuery("What is the verification code?"), false);

  const enriched = prompts.buildRetrievalQuery("What services do they offer?", [
    { role: "user", content: "What does this company Acme Logistics do?" },
    { role: "assistant", content: "Acme Logistics builds warehouse fulfillment software." },
  ]);
  assert.match(enriched, /Acme Logistics/);
  assert.match(enriched, /What services do they offer\?/);

  const unenriched = prompts.buildRetrievalQuery("What is the refund policy for annual subscriptions?", [
    { role: "user", content: "hello" },
    { role: "assistant", content: "Hi!" },
  ]);
  assert.equal(unenriched, "What is the refund policy for annual subscriptions?");
});

test("scenarios 1-3: Hello, How are you, What can you help me with skip rigid refusal and keep natural tone", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-key";

  try {
    for (const userMessage of ["Hello", "How are you?", "What can you help me with?"]) {
      const captured = [];
      global.fetch = createMockFetch(captured, {
        replyText: `Natural response to ${userMessage}`,
      });
      const state = createHarnessState();
      const rag = loadWithMocks("src/lib/rag-chat.ts", {
        "@/lib/prisma": { prisma: state.prisma },
      });

      const prep = await rag.prepareChatContext("ws-test-1", userMessage, []);
      assert.equal(prep.relevantChunks.length, 0);
      assert.doesNotMatch(
        prep.systemPrompt,
        /Respond exactly with:\s*['"]This information is not available/i
      );
      assert.match(prep.systemPrompt, /respond warmly and naturally without refusing/i);

      const result = await rag.generateRAGResponse("ws-test-1", userMessage, []);
      assert.equal(result.response, `Natural response to ${userMessage}`);
      assert.deepEqual(result.sources, []);
      assert.equal(
        captured.some((req) => req.url.includes(":embedContent")),
        false,
        `Should skip embedding lookup for pure conversational message: ${userMessage}`
      );
      assert.equal(
        captured.some((req) => req.url.includes(":generateContent")),
        true
      );
    }
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("scenario 4: What does this company do falls back to opening chunks when similarity scores are 0", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-key";

  try {
    const captured = [];
    // Query embedding orthogonal to stored chunks (seed 99 vs seed 1 & 2) and no overlapping lexical tokens
    global.fetch = createMockFetch(captured, {
      docEmbedding: makeFakeEmbedding(99),
      replyText: "Acme Logistics builds automated warehouse fulfillment software.",
    });
    const state = createHarnessState();
    const rag = loadWithMocks("src/lib/rag-chat.ts", {
      "@/lib/prisma": { prisma: state.prisma },
    });

    const prep = await rag.prepareChatContext("ws-test-1", "What does this company do?", []);
    assert.ok(prep.relevantChunks.length > 0, "Expected overview fallback to return opening chunks");
    assert.match(prep.relevantChunks[0].content, /Acme Logistics builds automated warehouse/);
    assert.match(prep.systemPrompt, /Acme Logistics builds automated warehouse/);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("scenarios 5-7: Refund policy, verification code, and unavailable document fact prompts", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-key";

  try {
    // Seed 2 matches chunk-policy
    const captured = [];
    global.fetch = createMockFetch(captured, {
      docEmbedding: makeFakeEmbedding(2),
      replyText: "Refunds are within 45 days and code is ALPHA-742.",
    });
    const state = createHarnessState();
    const rag = loadWithMocks("src/lib/rag-chat.ts", {
      "@/lib/prisma": { prisma: state.prisma },
    });

    const refundPrep = await rag.prepareChatContext("ws-test-1", "What is the refund policy?", []);
    assert.match(refundPrep.systemPrompt, /45 days of purchase/);

    const codePrep = await rag.prepareChatContext("ws-test-1", "What is the verification code?", []);
    assert.match(codePrep.systemPrompt, /ALPHA-742/);

    // Orthogonal query + lexical mismatch => no matching chunks => instructs not to fabricate
    const capturedMiss = [];
    global.fetch = createMockFetch(capturedMiss, {
      docEmbedding: makeFakeEmbedding(500),
      replyText: "I don't have the CEO's personal phone number in the uploaded documents.",
    });
    const missPrep = await rag.prepareChatContext(
      "ws-test-1",
      "What is the CEO's personal phone number?",
      []
    );
    assert.equal(missPrep.relevantChunks.length, 0);
    assert.match(missPrep.systemPrompt, /Never invent, guess, or fabricate facts/i);
    assert.match(missPrep.systemPrompt, /clearly and politely say/i);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("scenarios 8-10: Follow-up history context, mixed general+doc prompt, and empty workspace guard", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-key";

  try {
    const capturedFollowup = [];
    global.fetch = createMockFetch(capturedFollowup, {
      docEmbedding: makeFakeEmbedding(1),
      replyText: "They offer inventory sync, order routing, and returns automation.",
    });
    const state = createHarnessState();
    const rag = loadWithMocks("src/lib/rag-chat.ts", {
      "@/lib/prisma": { prisma: state.prisma },
    });

    const history = [
      { role: "assistant", content: "Welcome! How can I help?" },
      { role: "user", content: "What does Acme Logistics do?" },
      { role: "assistant", content: "They build automated warehouse fulfillment software." },
    ];

    const res = await rag.generateRAGResponse("ws-test-1", "What services do they offer?", history);
    assert.match(res.response, /inventory sync/);
    const genReq = capturedFollowup.find((r) => r.url.includes(":generateContent"));
    assert.ok(genReq);
    // Leading assistant greeting should be dropped so Gemini contents start with user turn
    assert.equal(genReq.body.contents[0].role, "user");
    assert.equal(genReq.body.contents[genReq.body.contents.length - 1].role, "user");
    assert.match(genReq.body.contents[0].parts[0].text, /Acme Logistics/);

    // Mixed general + document question
    const capturedMixed = [];
    global.fetch = createMockFetch(capturedMixed, { docEmbedding: makeFakeEmbedding(2) });
    const mixedPrep = await rag.prepareChatContext(
      "ws-test-1",
      "What are general SaaS SLA best practices and what is our refund policy?",
      []
    );
    assert.match(mixedPrep.systemPrompt, /45 days of purchase/);
    assert.match(mixedPrep.systemPrompt, /general.*reason/i);

    // Empty workspace: does not invent documents
    const capturedEmpty = [];
    global.fetch = createMockFetch(capturedEmpty, { docEmbedding: makeFakeEmbedding(5) });
    const emptyState = createHarnessState({ documents: [], chunks: [] });
    const emptyRag = loadWithMocks("src/lib/rag-chat.ts", {
      "@/lib/prisma": { prisma: emptyState.prisma },
    });
    const emptyPrep = await emptyRag.prepareChatContext("ws-test-1", "What does this company do?", []);
    assert.equal(emptyPrep.relevantChunks.length, 0);
    assert.match(emptyPrep.systemPrompt, /No documents have been uploaded to this workspace yet/i);
    assert.match(emptyPrep.systemPrompt, /Never invent, guess, or fabricate facts/i);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("streaming (/api/chat/stream), non-streaming (/api/chat), and widget (/api/widget/chat) behave consistently", async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-key";

  try {
    // 1. Streaming route
    const streamCaptured = [];
    global.fetch = createMockFetch(streamCaptured, {
      replyText: "Hello! Happy to help you today.",
    });
    const streamState = createHarnessState();
    const streamRoute = loadWithMocks("src/app/api/chat/stream/route.ts", {
      "@/lib/prisma": { prisma: streamState.prisma },
      "next-auth/next": { getServerSession: async () => ({ user: { id: "user-1" } }) },
      "@/lib/auth": { authOptions: {} },
    });

    const streamReq = new Request("http://localhost:3000/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "ws-test-1",
        message: "hello",
        conversationHistory: [{ role: "assistant", content: "Welcome!" }],
      }),
    });

    const streamRes = await streamRoute.POST(streamReq);
    assert.equal(streamRes.status, 200);
    const streamBody = await streamRes.text();
    assert.match(streamBody, /Hello! Happy to help you today\./);
    assert.equal(streamState.savedMessages.length, 2);
    assert.equal(streamState.savedMessages[0].role, "user");
    assert.equal(streamState.savedMessages[1].role, "assistant");

    // 2. Non-streaming /api/chat route
    const chatCaptured = [];
    global.fetch = createMockFetch(chatCaptured, {
      replyText: "Our refund window is 45 days.",
      docEmbedding: makeFakeEmbedding(2),
    });
    const chatState = createHarnessState();
    const chatRoute = loadWithMocks("src/app/api/chat/route.ts", {
      "@/lib/prisma": { prisma: chatState.prisma },
      "next-auth/next": { getServerSession: async () => ({ user: { id: "user-1" } }) },
      "@/lib/auth": { authOptions: {} },
    });

    const chatReq = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "ws-test-1",
        message: "What is the refund policy?",
      }),
    });

    const chatRes = await chatRoute.POST(chatReq);
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.equal(chatJson.response, "Our refund window is 45 days.");
    assert.ok(chatJson.sources.includes("doc-1"));

    // 3. Public widget route /api/widget/chat
    const widgetCaptured = [];
    global.fetch = createMockFetch(widgetCaptured, {
      replyText: "Hi there! Ask me anything about Acme Logistics.",
    });
    const widgetState = createHarnessState();
    const widgetRoute = loadWithMocks("src/app/api/widget/chat/route.ts", {
      "@/lib/prisma": { prisma: widgetState.prisma },
    });

    const widgetReq = new Request("http://localhost:3000/api/widget/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "pub_valid_key",
        message: "hello",
        sessionId: "widget-sess-1",
      }),
    });

    const widgetRes = await widgetRoute.POST(widgetReq);
    assert.equal(widgetRes.status, 200);
    const widgetJson = await widgetRes.json();
    assert.equal(widgetJson.response, "Hi there! Ask me anything about Acme Logistics.");
    const widgetGen = widgetCaptured.find((r) => r.url.includes(":generateContent"));
    assert.ok(widgetGen);
    assert.doesNotMatch(
      widgetGen.body.systemInstruction.parts[0].text,
      /This information is not available in the uploaded documents/i
    );
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});
