const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");
const bcrypt = require("bcrypt");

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
      // Ignore resolution errors and fall through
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

function createInMemoryPrisma(seed = {}) {
  const users = [...(seed.users || [])];
  const accounts = [...(seed.accounts || [])];
  const workspaces = [...(seed.workspaces || [])];
  const members = [...(seed.members || [])];
  let seq = 100;
  const nextId = (prefix) => `${prefix}_${++seq}`;

  const client = {
    user: {
      findUnique: async ({ where }) => {
        if (where.id) return users.find((u) => u.id === where.id) || null;
        if (where.email) return users.find((u) => u.email === where.email) || null;
        return null;
      },
      create: async ({ data }) => {
        if (users.some((u) => u.email === data.email)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const row = {
          id: nextId("usr"),
          name: data.name ?? null,
          email: data.email,
          emailVerified: data.emailVerified ?? null,
          image: data.image ?? null,
          password: data.password ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        users.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const idx = users.findIndex((u) => u.id === where.id);
        if (idx === -1) throw new Error("User not found");
        users[idx] = { ...users[idx], ...data, updatedAt: new Date() };
        return { ...users[idx] };
      },
    },
    account: {
      findUnique: async ({ where, include }) => {
        const key = where.provider_providerAccountId;
        const found = accounts.find(
          (a) => a.provider === key.provider && a.providerAccountId === key.providerAccountId
        );
        if (!found) return null;
        if (include?.user) {
          const u = users.find((usr) => usr.id === found.userId);
          return { ...found, user: u ? { ...u } : null };
        }
        return { ...found };
      },
      findFirst: async ({ where }) => {
        return (
          accounts.find(
            (a) =>
              (!where.userId || a.userId === where.userId) &&
              (!where.provider || a.provider === where.provider)
          ) || null
        );
      },
      create: async ({ data }) => {
        const dup = accounts.find(
          (a) => a.provider === data.provider && a.providerAccountId === data.providerAccountId
        );
        if (dup) throw Object.assign(new Error("Account exists"), { code: "P2002" });
        const row = { id: nextId("acc"), ...data };
        accounts.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const idx = accounts.findIndex((a) => a.id === where.id);
        if (idx === -1) throw new Error("Account not found");
        accounts[idx] = { ...accounts[idx], ...data };
        return { ...accounts[idx] };
      },
    },
    workspace: {
      create: async ({ data }) => {
        const row = {
          id: nextId("ws"),
          name: data.name,
          ownerId: data.ownerId,
          plan: "FREE",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        workspaces.push(row);
        return { ...row };
      },
    },
    workspaceMember: {
      findFirst: async ({ where }) => {
        return (
          members.find(
            (m) =>
              (!where.userId || m.userId === where.userId) &&
              (!where.workspaceId || m.workspaceId === where.workspaceId)
          ) || null
        );
      },
      create: async ({ data }) => {
        const row = {
          id: nextId("mem"),
          userId: data.userId,
          workspaceId: data.workspaceId,
          role: data.role,
        };
        members.push(row);
        return { ...row };
      },
    },
  };

  client.$transaction = async (fn) => fn(client);

  return { client, users, accounts, workspaces, members };
}

test("GitHub auth is completely removed from login, signup, and NextAuth provider configuration", () => {
  const loginSrc = fs.readFileSync(path.join(ROOT, "src/app/(auth)/login/page.tsx"), "utf8");
  const signupSrc = fs.readFileSync(path.join(ROOT, "src/app/(auth)/signup/page.tsx"), "utf8");
  const authSrc = fs.readFileSync(path.join(ROOT, "src/lib/auth.ts"), "utf8");

  assert.doesNotMatch(loginSrc, /github/i);
  assert.doesNotMatch(signupSrc, /github/i);
  assert.doesNotMatch(authSrc, /github/i);
  assert.match(loginSrc, /GoogleAuthButton/);
  assert.match(signupSrc, /GoogleAuthButton/);

  const prevId = process.env.GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  try {
    process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";
    const { client } = createInMemoryPrisma();
    const authMod = loadWithMocks("src/lib/auth.ts", { "@/lib/prisma": { prisma: client } });
    const opts = authMod.buildAuthOptions();
    const providerIds = opts.providers.map((p) => p.id);

    assert.deepEqual(providerIds, ["credentials", "google"]);
    assert.equal(opts.pages.signIn, "/login");
    assert.equal(opts.pages.error, "/login");
    assert.equal(opts.session.strategy, "jwt");

    // When Google env vars are missing, provider is omitted cleanly (no broken client_id=)
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    assert.equal(authMod.isGoogleOAuthConfigured(), false);
    const unconfiguredOpts = authMod.buildAuthOptions();
    assert.deepEqual(
      unconfiguredOpts.providers.map((p) => p.id),
      ["credentials"]
    );
  } finally {
    if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

test("Google OAuth provisions new user + personal OWNER workspace and populates internal session.user.id", async () => {
  const prevId = process.env.GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";

  try {
    const db = createInMemoryPrisma({
      workspaces: [{ id: "ws_other", name: "Existing Org", ownerId: "usr_other" }],
      members: [{ id: "mem_other", userId: "usr_other", workspaceId: "ws_other", role: "OWNER" }],
    });
    const authMod = loadWithMocks("src/lib/auth.ts", { "@/lib/prisma": { prisma: db.client } });
    const opts = authMod.buildAuthOptions();

    const oauthUser = {
      id: "google-sub-999111",
      email: "NewGoogleUser@Gmail.com",
      name: "Ada Lovelace",
      image: "https://example.com/ada.png",
    };
    const account = {
      provider: "google",
      type: "oauth",
      providerAccountId: "google-sub-999111",
      access_token: "tok-1",
      expires_at: 1999999999,
      token_type: "Bearer",
      scope: "openid email profile",
    };

    const allowed = await opts.callbacks.signIn({
      user: oauthUser,
      account,
      profile: { email: "NewGoogleUser@Gmail.com", email_verified: true },
    });

    assert.equal(allowed, true);
    assert.equal(db.users.length, 1);
    assert.equal(db.users[0].email, "newgoogleuser@gmail.com");
    assert.equal(db.users[0].password, null);
    assert.ok(db.users[0].emailVerified instanceof Date);
    assert.equal(db.accounts.length, 1);
    assert.equal(db.accounts[0].userId, db.users[0].id);

    // Personal workspace created (never joined to ws_other, never granted ADMIN on existing org)
    assert.equal(db.workspaces.length, 2);
    const createdWs = db.workspaces.find((w) => w.ownerId === db.users[0].id);
    assert.ok(createdWs);
    assert.equal(createdWs.name, "Ada Lovelace's Workspace");
    const newMemberships = db.members.filter((m) => m.userId === db.users[0].id);
    assert.equal(newMemberships.length, 1);
    assert.equal(newMemberships[0].workspaceId, createdWs.id);
    assert.equal(newMemberships[0].role, "OWNER");
    assert.equal(
      db.members.some((m) => m.userId === db.users[0].id && m.workspaceId === "ws_other"),
      false
    );

    // Verify JWT & session carry internal Prisma User.id, NOT Google sub ID
    assert.equal(oauthUser.id, db.users[0].id);
    const token = await opts.callbacks.jwt({
      token: { sub: "google-sub-999111" },
      user: oauthUser,
      account,
    });
    assert.equal(token.id, db.users[0].id);

    const session = await opts.callbacks.session({
      session: { user: { name: oauthUser.name, email: oauthUser.email }, expires: "2099-01-01" },
      token,
    });
    assert.equal(session.user.id, db.users[0].id);
  } finally {
    if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

test("Google OAuth links existing verified user without duplicating accounts and keeps existing workspaces & password login", async () => {
  const passwordHash = await bcrypt.hash("ExistingSecret!123", 10);
  const db = createInMemoryPrisma({
    users: [
      {
        id: "usr_existing_1",
        email: "existing@example.com",
        name: "Existing Owner",
        emailVerified: null,
        image: null,
        password: passwordHash,
      },
    ],
    workspaces: [{ id: "ws_existing_1", name: "Existing Co", ownerId: "usr_existing_1" }],
    members: [
      { id: "mem_existing_1", userId: "usr_existing_1", workspaceId: "ws_existing_1", role: "OWNER" },
    ],
  });

  const authMod = loadWithMocks("src/lib/auth.ts", { "@/lib/prisma": { prisma: db.client } });
  const opts = authMod.buildAuthOptions();

  // Sign in via Google with matching verified email
  const oauthUser = {
    id: "google-sub-777",
    email: "EXISTING@example.com",
    name: "Google Name",
    image: "https://example.com/pic.png",
  };
  const account = {
    provider: "google",
    type: "oauth",
    providerAccountId: "google-sub-777",
    access_token: "acc-token-1",
  };

  const firstResult = await opts.callbacks.signIn({
    user: oauthUser,
    account,
    profile: { email: "EXISTING@example.com", email_verified: true },
  });
  assert.equal(firstResult, true);
  assert.equal(db.users.length, 1, "Must not create duplicate user");
  assert.equal(db.workspaces.length, 1, "Must preserve existing workspace without extra workspace");
  assert.equal(db.members.length, 1);
  assert.equal(db.users[0].password, passwordHash, "Must preserve existing password hash");
  assert.equal(oauthUser.id, "usr_existing_1");
  assert.equal(db.accounts.length, 1);
  assert.equal(db.accounts[0].userId, "usr_existing_1");

  // Repeat Google sign-in reuses linked Account and updates access token
  const secondResult = await opts.callbacks.signIn({
    user: { id: "google-sub-777", email: "existing@example.com" },
    account: { ...account, access_token: "acc-token-2" },
    profile: { email: "existing@example.com", email_verified: true },
  });
  assert.equal(secondResult, true);
  assert.equal(db.users.length, 1);
  assert.equal(db.accounts.length, 1);
  assert.equal(db.accounts[0].access_token, "acc-token-2");

  // Existing password login still works
  const credProvider = opts.providers.find((p) => p.id === "credentials");
  const authed = await credProvider.options.authorize({
    email: "Existing@example.com",
    password: "ExistingSecret!123",
  });
  assert.equal(authed.id, "usr_existing_1");
});

test("Security: unverified Google emails and conflicting Google account links are rejected", async () => {
  const db = createInMemoryPrisma({
    users: [{ id: "usr_1", email: "victim@example.com", name: "Victim", password: null }],
    accounts: [{ id: "acc_1", userId: "usr_1", type: "oauth", provider: "google", providerAccountId: "sub-legit" }],
    workspaces: [{ id: "ws_1", name: "Victim WS", ownerId: "usr_1" }],
    members: [{ id: "mem_1", userId: "usr_1", workspaceId: "ws_1", role: "OWNER" }],
  });

  const authMod = loadWithMocks("src/lib/auth.ts", { "@/lib/prisma": { prisma: db.client } });
  const opts = authMod.buildAuthOptions();

  // Unverified email rejected
  const unverifiedRes = await opts.callbacks.signIn({
    user: { id: "sub-bad", email: "victim@example.com" },
    account: { provider: "google", type: "oauth", providerAccountId: "sub-bad" },
    profile: { email: "victim@example.com", email_verified: false },
  });
  assert.equal(unverifiedRes, "/login?error=EmailNotVerified");
  assert.equal(db.accounts.length, 1);

  // Conflicting providerAccountId for already-linked email rejected
  const conflictRes = await opts.callbacks.signIn({
    user: { id: "sub-other", email: "victim@example.com" },
    account: { provider: "google", type: "oauth", providerAccountId: "sub-other" },
    profile: { email: "victim@example.com", email_verified: true },
  });
  assert.equal(conflictRes, "/login?error=AccountConflict");
  assert.equal(db.accounts.length, 1);
  assert.equal(db.accounts[0].providerAccountId, "sub-legit");

  // Open redirects blocked in NextAuth redirect callback
  assert.equal(
    await opts.callbacks.redirect({ url: "https://evil.example/steal", baseUrl: "http://localhost:3000" }),
    "http://localhost:3000/dashboard"
  );
  assert.equal(
    await opts.callbacks.redirect({ url: "//evil.example/steal", baseUrl: "http://localhost:3000" }),
    "http://localhost:3000/dashboard"
  );
  assert.equal(
    await opts.callbacks.redirect({ url: "/invite?token=abc", baseUrl: "http://localhost:3000" }),
    "http://localhost:3000/invite?token=abc"
  );
});

test("Auth UI helpers map cancellation/OAuth errors clearly and sanitize callback URLs", () => {
  const errMod = loadWithMocks("src/lib/auth-errors.ts");

  assert.match(errMod.getAuthErrorMessage("AccessDenied"), /cancelled|denied/i);
  assert.match(errMod.getAuthErrorMessage("OAuthConfiguration"), /GOOGLE_CLIENT_ID/);
  assert.match(errMod.getAuthErrorMessage("EmailNotVerified"), /not verified/i);
  assert.match(errMod.getAuthErrorMessage("OAuthCallback"), /authentication/i);
  assert.equal(errMod.getAuthErrorMessage(""), null);

  assert.equal(errMod.sanitizeCallbackUrl("/dashboard", "http://localhost:3000"), "/dashboard");
  assert.equal(
    errMod.sanitizeCallbackUrl("https://app.docxbot.test/invite?token=123", "https://app.docxbot.test"),
    "/invite?token=123"
  );
  assert.equal(
    errMod.sanitizeCallbackUrl("https://attacker.test/phish", "http://localhost:3000"),
    "/dashboard"
  );
  assert.equal(errMod.sanitizeCallbackUrl("//attacker.test/phish"), "/dashboard");
});

test("NextAuth route generates Google OAuth callback URL and handles cancellation/invalid callbacks without crashing", async () => {
  const prevId = process.env.GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  const prevUrl = process.env.NEXTAUTH_URL;
  const prevNextSecret = process.env.NEXTAUTH_SECRET;

  process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";
  process.env.NEXTAUTH_URL = "http://localhost:3000";
  process.env.NEXTAUTH_SECRET = "unit-test-secret-0123456789";

  try {
    const NextAuth = require("next-auth").default;
    const db = createInMemoryPrisma();
    const authMod = loadWithMocks("src/lib/auth.ts", {
      "@/lib/prisma": { prisma: db.client },
    });
    const options = authMod.buildAuthOptions();

    async function callNextAuth({ method, nextauth, query = {}, body = undefined, cookies = {} }) {
      const headersOut = {};
      let statusCode = 200;
      let jsonBody;
      let rawBody;

      const res = {
        headers: headersOut,
        status(code) {
          statusCode = code;
          return res;
        },
        getHeader(key) {
          return headersOut[key.toLowerCase()];
        },
        setHeader(key, value) {
          headersOut[key.toLowerCase()] = value;
          return res;
        },
        json(payload) {
          jsonBody = payload;
          return res;
        },
        send(payload) {
          rawBody = payload;
          return res;
        },
        end() {
          return res;
        },
      };

      const req = {
        method,
        headers: { host: "localhost:3000" },
        cookies,
        query: { nextauth, ...query },
        body,
      };

      await NextAuth(req, res, options);
      return { status: statusCode, headers: headersOut, body: jsonBody ?? rawBody };
    }

    // 1. /api/auth/providers lists google with localhost callbackUrl and omits github
    const provRes = await callNextAuth({ method: "GET", nextauth: ["providers"] });
    assert.equal(provRes.status, 200);
    assert.equal("github" in provRes.body, false);
    assert.equal(provRes.body.google.callbackUrl, "http://localhost:3000/api/auth/callback/google");

    // 2. /api/auth/csrf -> /api/auth/signin/google generates Google auth redirect
    const csrfRes = await callNextAuth({ method: "GET", nextauth: ["csrf"] });
    assert.equal(csrfRes.status, 200);
    const csrfToken = csrfRes.body.csrfToken;
    const setCookies = Array.isArray(csrfRes.headers["set-cookie"])
      ? csrfRes.headers["set-cookie"]
      : csrfRes.headers["set-cookie"]
        ? [csrfRes.headers["set-cookie"]]
        : [];
    const cookieMap = {};
    for (const sc of setCookies) {
      const pair = sc.split(";")[0];
      const idx = pair.indexOf("=");
      if (idx > 0) cookieMap[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
    }

    const signinRes = await callNextAuth({
      method: "POST",
      nextauth: ["signin", "google"],
      cookies: cookieMap,
      body: {
        csrfToken,
        callbackUrl: "http://localhost:3000/dashboard",
        json: "true",
      },
    });
    assert.equal(signinRes.status, 200);
    assert.match(signinRes.body.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    assert.match(
      signinRes.body.url,
      /redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fcallback%2Fgoogle/
    );

    // 3. Invalid OAuth callback (missing/invalid state) redirects cleanly to NextAuth error handler -> /login?error=...
    const invalidCbRes = await callNextAuth({
      method: "GET",
      nextauth: ["callback", "google"],
      query: { code: "bad-code", state: "bad-state" },
    });
    assert.equal(invalidCbRes.status, 302);
    assert.match(invalidCbRes.headers.location || "", /error=OAuthCallback/);

    const errPageRes = await callNextAuth({
      method: "GET",
      nextauth: ["error"],
      query: { error: "OAuthCallback" },
    });
    assert.equal(errPageRes.status, 302);
    assert.match(errPageRes.headers.location || "", /\/api\/auth\/signin\?error=OAuthCallback/);

    const signinErrRes = await callNextAuth({
      method: "GET",
      nextauth: ["signin"],
      query: { error: "OAuthCallback" },
    });
    assert.equal(signinErrRes.status, 302);
    assert.match(signinErrRes.headers.location || "", /\/login\?.*error=OAuthCallback/);

    const accessDeniedRes = await callNextAuth({
      method: "GET",
      nextauth: ["error"],
      query: { error: "AccessDenied" },
    });
    assert.equal(accessDeniedRes.status, 302);
    assert.match(accessDeniedRes.headers.location || "", /\/login\?error=AccessDenied/);

    // 4. Route handler uses public Render origin (never internal localhost:10000) on unconfigured redirect
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    process.env.NEXTAUTH_URL = "https://ai-saas-project-3.onrender.com";
    const { NextRequest } = require("next/server");
    const route = loadWithMocks("src/app/api/auth/[...nextauth]/route.ts", {
      "@/lib/prisma": { prisma: db.client },
    });
    const missingCbReq = new NextRequest(
      "http://localhost:10000/api/auth/callback/google?code=abc&state=xyz",
      {
        method: "GET",
        headers: {
          "x-forwarded-host": "ai-saas-project-3.onrender.com",
          "x-forwarded-proto": "https",
          host: "localhost:10000",
        },
      }
    );
    const missingCbRes = await route.GET(missingCbReq, {
      params: { nextauth: ["callback", "google"] },
    });
    assert.equal(missingCbRes.status, 307);
    assert.equal(
      missingCbRes.headers.get("location"),
      "https://ai-saas-project-3.onrender.com/login?error=OAuthConfiguration"
    );

    // 5. Fallback to NEXTAUTH_URL when proxy headers are stripped from internal localhost:10000 URL
    const noProxyCbReq = new NextRequest(
      "http://localhost:10000/api/auth/callback/google?code=abc&state=xyz",
      { method: "GET" }
    );
    const noProxyCbRes = await route.GET(noProxyCbReq, {
      params: { nextauth: ["callback", "google"] },
    });
    assert.equal(noProxyCbRes.status, 307);
    assert.equal(
      noProxyCbRes.headers.get("location"),
      "https://ai-saas-project-3.onrender.com/login?error=OAuthConfiguration"
    );

    // 6. When NEXTAUTH_URL + Google creds are set for production, callbackUrl uses public Render origin
    process.env.GOOGLE_CLIENT_ID = "prod-google-id";
    process.env.GOOGLE_CLIENT_SECRET = "prod-google-secret";
    process.env.NEXTAUTH_URL = "https://ai-saas-project-3.onrender.com";
    const prodOptions = loadWithMocks("src/lib/auth.ts", {
      "@/lib/prisma": { prisma: db.client },
    }).buildAuthOptions();
    let prodBody;
    await NextAuth(
      { method: "GET", headers: { host: "ai-saas-project-3.onrender.com" }, cookies: {}, query: { nextauth: ["providers"] } },
      { headers: {}, status() { return this; }, getHeader() {}, setHeader() { return this; }, json(p) { prodBody = p; return this; }, send(p) { prodBody = p; return this; }, end() { return this; } },
      prodOptions
    );
    assert.equal(
      prodBody.google.callbackUrl,
      "https://ai-saas-project-3.onrender.com/api/auth/callback/google"
    );
  } finally {
    if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = prevUrl;
    if (prevNextSecret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = prevNextSecret;
  }
});

test("Regression: stale Prisma client missing Account delegate fails explicitly instead of undefined.findUnique, package.json generates Prisma & binds PORT, and login has no broken forgot-password link", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts.postinstall || "", /prisma generate/);
  assert.match(pkg.scripts.build || "", /prisma generate/);
  assert.match(pkg.scripts.start || "", /\$\{PORT:-3000\}|--port|-p/);

  const loginSrc = fs.readFileSync(path.join(ROOT, "src/app/(auth)/login/page.tsx"), "utf8");
  assert.doesNotMatch(loginSrc, /forgot-password/);

  const db = createInMemoryPrisma();
  const stalePrisma = { ...db.client, account: undefined };
  stalePrisma.$transaction = async (fn) => fn(stalePrisma);

  const authMod = loadWithMocks("src/lib/auth.ts", {
    "@/lib/prisma": { prisma: stalePrisma },
  });

  await assert.rejects(
    () =>
      authMod.resolveOrProvisionGoogleUser({
        email: "stale@example.com",
        emailVerified: true,
        account: {
          type: "oauth",
          provider: "google",
          providerAccountId: "sub-stale",
          access_token: null,
          refresh_token: null,
          expires_at: null,
          token_type: null,
          scope: null,
          id_token: null,
          session_state: null,
        },
      }),
    (err) => err && err.name === "OAuthFlowError" && err.code === "OAuthConfiguration"
  );

  const opts = authMod.buildAuthOptions();
  const signInRes = await opts.callbacks.signIn({
    user: { id: "sub-stale", email: "stale@example.com" },
    account: { provider: "google", type: "oauth", providerAccountId: "sub-stale" },
    profile: { email: "stale@example.com", email_verified: true },
  });
  assert.equal(signInRes, "/login?error=OAuthConfiguration");
});
