#!/usr/bin/env node
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { restoreDrill } from "./restore-drill.mjs";
import { chromium } from "playwright";
import { startLocal, startRemote } from "./instances.mjs";
import { createRemoteJWKSet, jwtVerify, decodeJwt } from "jose";

const STAGE = process.env.E2E_STAGE;
const PORT = 8790 + Math.floor(Math.random() * 100);
const instance = STAGE
  ? await startRemote({ stage: STAGE })
  : await startLocal({ issuer: `http://localhost:${PORT}`, port: PORT });
const BASE = instance.base;
const MCP = `${BASE}/mcp`;

let failures = 0;
let section = "";
function check(name, cond, extra = "") {
  if (cond) console.log(`  ok   ${name}`);
  else {
    console.error("Last main-page navigation", lastNavigation);
    failures++;
    console.error(
      `  FAIL [${section}] ${name} ${typeof extra === "string" ? extra : JSON.stringify(extra)}`,
    );
  }
}
function step(name) {
  section = name;
  console.log(`\n== ${name} ==`);
}

const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const pkce = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
};
const form = (o) => new URLSearchParams(o).toString();

step("setup");
const sql = instance.sql;
const now = Math.floor(Date.now() / 1000);
const adminToken = b64url(randomBytes(32));
await sql(
  `INSERT INTO users (id, created_at, name, email, is_admin, updated_at) VALUES ('admin-1', ${now}, 'Ada Admin', 'ada@example.test', 1, ${now});` +
    `INSERT INTO enrollment_tokens (token_hash, user_id, created_at, expires_at) VALUES ('${sha256Hex(adminToken)}', 'admin-1', ${now}, ${now + 3600});`,
);
console.log(`  ${instance.remote ? "deployed" : "cf dev"} on ${BASE} (${instance.work})`);

const browser = await chromium.launch();
const ctx = await browser.newContext();
ctx.setDefaultTimeout(15000);
const page = await ctx.newPage();
let lastNavigation = { route: "unknown", status: 0 };
let passkeyRetryAt = 0;
page.on("response", (response) => {
  const url = new URL(response.url());
  if (
    url.origin === BASE &&
    url.pathname.startsWith("/webauthn/") &&
    response.status() === 429 &&
    response.headers()["retry-after"] === "60"
  ) {
    passkeyRetryAt = Date.now() + 60000;
    console.log("  passkey endpoint returned 429 with a 60-second retry window");
  }
});
page.on("response", (r) => {
  if (r.request().isNavigationRequest() && r.request().frame() === page.mainFrame()) {
    const path = new URL(r.url()).pathname;
    lastNavigation = {
      route: [
        "/admin/users",
        "/admin/users/invites",
        "/login",
        "/authorize",
        "/enroll",
        "/",
      ].includes(path)
        ? path
        : "other route",
      status: r.status(),
    };
  }
});
const cdp = await ctx.newCDPSession(page);
await cdp.send("WebAuthn.enable");
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: {
    protocol: "ctap2",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  },
});
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

async function authorizeInBrowser(params, { approve } = {}) {
  const redirect = new URL(params.redirect_uri);
  let captured = null;
  const onReq = (r) => {
    const u = new URL(r.url());
    if (u.origin === redirect.origin && u.pathname === redirect.pathname) captured = u;
  };
  page.on("request", onReq);
  await page.goto(`${BASE}/authorize?${new URLSearchParams(params)}`).catch(() => {});
  if (
    !captured &&
    approve !== undefined &&
    (await page
      .waitForSelector("form[action='/authorize/decision']", { timeout: 5000 })
      .catch(() => null))
  ) {
    await page.click(`button[value='${approve ? "allow" : "deny"}']`).catch(() => {});
    for (let i = 0; i < 50 && !captured; i++) await page.waitForTimeout(100);
  }
  page.off("request", onReq);
  if (captured)
    await page
      .waitForURL((u) => u.href.startsWith("chrome-error:") || u.origin === redirect.origin, {
        timeout: 5000,
      })
      .catch(() => {});
  await page.waitForLoadState("load").catch(() => {});
  return captured;
}

async function settledGoto(p, url) {
  for (let i = 0; i < 3; i++) {
    try {
      return await p.goto(url);
    } catch (e) {
      if (!String(e).includes("interrupted by another navigation")) throw e;
      await p.waitForLoadState("load").catch(() => {});
    }
  }
  return p.goto(url);
}

async function waitForMail(match, skip = 0) {
  for (let i = 0; i < 40; i++) {
    const mail = instance
      .outbox?.()
      .slice(skip)
      .find((m) => match(m) && m.text);
    if (mail) return mail;
    await new Promise((r) => setTimeout(r, 100));
  }
  return instance.outbox?.().slice(skip).find(match) ?? null;
}

async function enrollmentStatus(token) {
  const probe = () =>
    fetch(BASE + "/webauthn/register/options", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollmentToken: token }),
    });
  let response = await probe();
  if (response.status === 429 && response.headers.get("retry-after") === "60") {
    console.log("  enrollment check waiting for the rate-limit window");
    await new Promise((resolve) => setTimeout(resolve, 60000));
    response = await probe();
  }
  return response.status;
}

async function stepUp(next) {
  await settledGoto(page, `${BASE}/login?reauth=1&next=${encodeURIComponent(next)}`);
  const arrived = (u) => u.pathname === next.split(/[?#]/)[0];
  for (let i = 0; i < 3; i++) {
    const delay = passkeyRetryAt - Date.now();
    if (delay > 0) await page.waitForTimeout(delay);
    await page.click("#passkey-btn", { timeout: 3000 }).catch(() => {});
    const ok = await page
      .waitForURL(arrived, { timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return;
  }
  await page.waitForURL(arrived, { timeout: 5000 });
}

async function mcpCall(token, method, params = {}, headers = {}) {
  const r = await fetch(MCP, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return {
    status: r.status,
    www: r.headers.get("www-authenticate"),
    body: await r.json().catch(() => null),
  };
}

try {
  step("enroll + sign in with a passkey");
  await page.goto(`${BASE}/enroll#${adminToken}`);
  await page.fill("#key-name", "E2E key");
  await page.click("#enroll-btn");
  await page.waitForURL(`${BASE}/?**`, { timeout: 15000 }).catch(() => {});
  check("enrollment lands on home", new URL(page.url()).pathname === "/", page.url());
  check("home greets the user", (await page.textContent("h1"))?.includes("Ada"));
  const creds = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  check(
    "authenticator holds one resident credential",
    creds.credentials.length === 1 && creds.credentials[0].isResidentCredential,
  );
  const reuse = await fetch(`${BASE}/webauthn/register/options`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enrollmentToken: adminToken }),
  });
  check("enrollment link is single-use", reuse.status === 400);
  const legacy = await fetch(`${BASE}/enroll/${adminToken}`);
  check("path-style enrollment links are gone", legacy.status === 404);

  await page.click("form[action='/logout'] button");
  await page.waitForURL(/\/login/);
  check("logout lands on sign-in", page.url().includes("/login"));
  await page.click("#passkey-btn", { timeout: 3000 }).catch(() => {});
  await page.waitForURL(`${BASE}/`, { timeout: 15000 }).catch(() => {});
  check("passkey sign-in works", new URL(page.url()).pathname === "/", page.url());
  const cookies = await ctx.cookies(BASE);
  const sess = cookies.find((c) => c.name === "__Host-idp_session");
  check(
    "session cookie is __Host-, HttpOnly, Secure",
    !!sess && sess.httpOnly && sess.secure && sess.path === "/",
    sess,
  );

  step("credential changes require a fresh passkey recheck");
  await page.goto(BASE + "/account");
  await page.click("[data-check-key]");
  await page.getByText(/^Tested /).waitFor();
  check(
    "testing a named passkey keeps the current session",
    (await ctx.cookies(BASE)).find((c) => c.name === "__Host-idp_session")?.value === sess.value,
  );
  const beforeStepUp = await page.request.post(`${BASE}/webauthn/register/options`, { data: {} });
  check(
    "fresh login session alone cannot add a passkey",
    beforeStepUp.status() === 401 && (await beforeStepUp.json()).error === "reauth_required",
  );
  await page.goto(`${BASE}/login?reauth=1&next=${encodeURIComponent("/account#passkeys")}`);
  await page.click("#passkey-btn", { timeout: 3000 }).catch(() => {});
  await page.waitForURL(/\/account/, { timeout: 15000 });
  const afterStepUp = await page.request.post(`${BASE}/webauthn/register/options`, { data: {} });
  check("explicit passkey recheck allows add-key options", afterStepUp.status() === 200);

  step("admin UI");
  for (const p of [
    "/admin",
    "/admin/users",
    "/admin/users/admin-1",
    "/admin/groups",
    "/admin/apps",
    "/admin/clients",
    "/admin/audit",
    "/admin/connect",
    "/admin/tokens",
    "/admin/metrics",
    "/admin/settings",
    "/admin/settings/sign-in",
    "/admin/settings/email",
    "/admin/settings/clients",
    "/admin/settings/keys",
    "/admin/settings/cloudflare",
    "/admin/settings/about",
    "/account",
  ]) {
    const r = await page.goto(BASE + p);
    check(`GET ${p} renders`, r?.status() === 200, String(r?.status()));
  }
  check(
    "every page is standards mode",
    await page.evaluate(() => document.compatMode === "CSS1Compat"),
  );

  await page.goto(`${BASE}/admin/groups`);
  await page.click("[data-open='new-group']");
  await page.fill("#new-group input[name=name]", "family");
  await page.click("#new-group button[type=submit]");
  await page.waitForLoadState();
  check("group created via UI", (await page.textContent("body")).includes("family"));

  await page.goto(`${BASE}/admin/users/admin-1`);
  await page.click("label.chip-toggle:has-text('family')");
  await page.click("form[action='/admin/preview/users/admin-1/groups'] button[type=submit]");
  await page.waitForLoadState();

  await page.getByRole("button", { name: "Apply change" }).click();
  step("app groups, grants and the launcher");
  await page.goto(`${BASE}/admin/apps`);
  check(
    "catalog omits inactive app and group editors",
    (await page
      .locator("dialog[id^='edit-'],dialog[id^='access-'],#new-app,#new-app-group")
      .count()) === 0,
  );
  await page.click("[data-open='new-app-group']");
  await page.fill("#new-app-group input[name=name]", "Home");
  await page.click("#new-app-group button[type=submit]");
  await page.waitForLoadState();
  check(
    "app group created via UI",
    (await sql("SELECT COUNT(*) AS n FROM app_groups WHERE name = 'Home'"))[0]?.n === 1,
  );
  await page.click("[data-open='new-app']");
  await page.fill("#new-app input[name=name]", "Solar Panel");
  await page.fill("#new-app input[name=url]", "https://solar.example.test");
  await page.selectOption("#new-app select[name=appGroup]", { label: "Home" });
  await page.click("#new-app label.chip-toggle:has-text('family')");
  await page.click("#new-app button[type=submit]");
  await page.waitForLoadState();
  const solar = (await sql("SELECT id, slug FROM apps WHERE name = 'Solar Panel'"))[0];
  check("app gets a slug from its name", solar?.slug === "solar-panel", JSON.stringify(solar));
  const grantForm = `#access-${solar?.id} form[action='/admin/preview/apps/${solar?.id}/grants']`;
  await page.click(`[data-open='access-${solar?.id}']`);
  await page.selectOption(`${grantForm} select[name=subject]`, { label: "family" });
  await page.fill(`${grantForm} input[name=role]`, "reader");
  await page.click(`${grantForm} button[type=submit]`);
  await page.waitForLoadState();
  check(
    "grant preview explains inherited access",
    (await page.textContent("body")).includes("Keeps access"),
  );
  await page.getByRole("button", { name: "Apply change" }).click();
  const roles = (
    await sql(`SELECT role FROM app_grants WHERE app_id = '${solar?.id}' ORDER BY role`)
  ).map((r) => r.role);
  check(
    "initial group access plus a role grant via UI",
    JSON.stringify(roles) === JSON.stringify([null, "reader"]),
    JSON.stringify(roles),
  );
  await page.goto(`${BASE}/`);
  check(
    "launcher shows the app group as a section",
    await page.isVisible(".launcher-section h3:has-text('Home') >> nth=0"),
  );
  check(
    "tiles open in a new tab",
    (await page.getAttribute(".tile:has-text('Solar Panel')", "target")) === "_blank",
  );
  await page.click(`form[action='/apps/${solar?.id}/favorite'] button`);
  await page.waitForLoadState();
  check(
    "favorited app shows under Favorites",
    await page.isVisible(
      ".launcher-section:has(h3:has-text('Favorites')) .tile:has-text('Solar Panel')",
    ),
  );

  await sql(
    Array.from(
      { length: 6 },
      (_, i) =>
        `INSERT INTO apps (id, name, url, created_at) VALUES ('search-${i}', 'Library ${i}', 'https://library.example.test', ${now});
       INSERT INTO app_grants (id, app_id, user_id, created_at) VALUES ('search-${i}', 'search-${i}', 'admin-1', ${now});`,
    ).join("\n"),
  );
  await page.reload();
  const search = page.getByRole("searchbox", { name: "Find an app" });
  await search.fill("LIBRARY");
  check(
    "launcher search filters tiles and hides empty sections",
    (await page.locator("#launcher [data-filter-text]:visible").count()) === 6 &&
      (await page.locator("#launcher [data-filter-section]:visible").count()) === 1,
  );
  await search.fill("");
  check(
    "clearing search restores groups and favorites",
    (await page.locator("#launcher [data-filter-section]:visible").count()) === 3,
  );
  await sql(
    "DELETE FROM apps WHERE id IN ('search-0','search-1','search-2','search-3','search-4','search-5')",
  );

  await page.goto(`${BASE}/admin/users`);
  await page.click("button[data-open='invite']");
  await page.fill("#invite input[name=name]", "Bob Member");
  await page.fill("#invite input[name=email]", "bob@example.test");
  await page.click("#invite button[type=submit]");
  await page.waitForLoadState();
  const invite = await page.getAttribute("[data-copy]", "data-copy");
  check("invite keeps bearer out of request path", !!invite?.startsWith(`${BASE}/enroll#`), invite);

  await page.goto(`${BASE}/admin/clients`);
  await page.click("button[data-open='new-client']");
  await page.fill("#new-client input[name=name]", "Test App");
  await page.fill("#new-client textarea[name=redirectUris]", "https://app.example.test/callback");
  await page.click("#new-client label.chip-toggle:has-text('family')");
  await page.click("#new-client button[type=submit]");
  await page.waitForLoadState();
  const copies = await page.$$eval("[data-copy]", (els) =>
    els.map((e) => e.getAttribute("data-copy")),
  );
  const CLIENT_ID = copies[0];
  const CLIENT_SECRET = copies[1];
  check(
    "client registered with id + secret",
    !!CLIENT_ID && !!CLIENT_SECRET && CLIENT_SECRET.length > 30,
  );
  const detail = await page.goto(`${BASE}/admin/clients/${encodeURIComponent(CLIENT_ID)}`);
  check("client detail page", detail?.status() === 200);

  step("same-origin guard");
  {
    const r = await page.request.post(`${BASE}/admin/groups`, {
      form: { name: "evil" },
      headers: { origin: "https://evil.example.test", "sec-fetch-site": "same-site" },
      maxRedirects: 0,
    });
    check("cross-origin admin POST is refused", r.status() === 403, String(r.status()));
    const g = (await sql("SELECT COUNT(*) AS n FROM groups WHERE name = 'evil'"))[0]?.n;
    check("…and changed nothing", g === 0);
  }

  step("OIDC authorization code flow");
  const JWKS = createRemoteJWKSet(new URL(`${BASE}/jwks`));
  const { verifier, challenge } = pkce();
  const cb = await authorizeInBrowser({
    client_id: CLIENT_ID,
    redirect_uri: "https://app.example.test/callback",
    response_type: "code",
    scope: "openid profile email groups",
    state: "s1",
    nonce: "n1",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  check("redirected with code", !!cb?.searchParams.get("code"), cb?.toString());
  check(
    "state + iss echoed",
    cb?.searchParams.get("state") === "s1" && cb?.searchParams.get("iss") === BASE,
  );
  const code = cb?.searchParams.get("code");
  const basic = "Basic " + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
  const tokenReq = (body, auth = basic) =>
    fetch(`${BASE}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(auth ? { authorization: auth } : {}),
      },
      body: form(body),
    });
  const tr = await tokenReq({
    grant_type: "authorization_code",
    code,
    redirect_uri: "https://app.example.test/callback",
    code_verifier: verifier,
  });
  const tok = await tr.json();
  check("token endpoint 200", tr.status === 200, tok);
  check("token response is no-store", tr.headers.get("cache-control") === "no-store");
  const { payload: idp } = await jwtVerify(tok.id_token, JWKS, {
    issuer: BASE,
    audience: CLIENT_ID,
  });
  check(
    "id_token claims",
    idp.email === "ada@example.test" && idp.nonce === "n1" && idp.groups?.includes("family"),
    idp,
  );
  check(
    "auth_time is the ceremony time, not mint time",
    typeof idp.auth_time === "number" && idp.auth_time <= idp.iat,
    idp,
  );
  check("no refresh token without offline_access", !tok.refresh_token);
  const replay = await tokenReq({
    grant_type: "authorization_code",
    code,
    redirect_uri: "https://app.example.test/callback",
    code_verifier: verifier,
  });
  check("auth code is single-use", replay.status === 400);
  const ui = await fetch(`${BASE}/userinfo`, {
    headers: { authorization: `Bearer ${tok.access_token}` },
  });
  check(
    "userinfo with access token",
    ui.status === 200 && (await ui.json()).email === "ada@example.test",
  );
  const uiId = await fetch(`${BASE}/userinfo`, {
    headers: { authorization: `Bearer ${tok.id_token}` },
  });
  check("an ID token is NOT accepted as an access token", uiId.status === 401);

  step("regression: app tokens can't drive the admin API");
  {
    const r = await mcpCall(tok.access_token, "tools/list");
    check("app access token rejected at /mcp", r.status === 401, r);
    check(
      "401 advertises resource metadata + scope",
      r.www?.includes("resource_metadata=") && r.www?.includes('scope="mcp"'),
      r.www,
    );
  }

  step("prompt / max_age");
  {
    const pn = await fetch(
      `${BASE}/authorize?${new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: "https://app.example.test/callback", response_type: "code", scope: "openid", prompt: "none", code_challenge: challenge, code_challenge_method: "S256" })}`,
      { redirect: "manual" },
    );
    check(
      "prompt=none without a session → login_required",
      (pn.headers.get("location") ?? "").includes("error=login_required"),
    );
    const reauth = await ctx.newPage();
    await reauth.goto(
      `${BASE}/authorize?${new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: "https://app.example.test/callback", response_type: "code", scope: "openid", prompt: "login", code_challenge: challenge, code_challenge_method: "S256" })}`,
    );
    check(
      "prompt=login forces the sign-in page",
      reauth.url().includes("/login") && reauth.url().includes("reauth=1"),
      reauth.url(),
    );
    check(
      "sign-in page names the app",
      ((await reauth.textContent("body").catch(() => "")) ?? "").includes("Test App"),
    );
    await reauth.close();
  }

  step("MCP discovery");
  {
    const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
    check(
      "PRM resource is the MCP URL",
      prm.resource === MCP && prm.authorization_servers?.[0] === BASE,
    );
    const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
    check(
      "AS metadata: CIMD + none + S256 + offline_access",
      as.client_id_metadata_document_supported === true &&
        as.token_endpoint_auth_methods_supported.includes("none") &&
        as.code_challenge_methods_supported.includes("S256") &&
        as.scopes_supported.includes("offline_access"),
    );
  }

  step("MCP via dynamic client registration (Cursor/Claude Code style)");
  await stepUp("/admin");
  step("submit local feedback and preview forwarding");
  const summary = "Feedback rehearsal " + now;
  await page.goto(BASE + "/feedback");
  await page.getByLabel("What is this about?").selectOption("idea");
  await page.getByLabel("Short summary").fill(summary);
  await page.getByRole("button", { name: "Send to local admin" }).click();
  await page.getByText("Sent to your local admin.", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Review local feedback" }).click();
  const localReport = page
    .locator("section.card")
    .filter({ has: page.getByRole("heading", { name: summary, exact: true }) });
  await localReport.getByRole("link", { name: "Preview what to forward" }).click();
  check(
    "local admin can preview the forwarded summary",
    (await page.getByRole("textbox", { name: /^Summary/ }).inputValue()) === summary,
  );
  if (instance.remote) {
    const route = new URL(page.url()).pathname;
    const local = { id: Number(route.split("/")[3]) };
    const destination = "https://edge-idp-feedback-staging.tannerwj.dev";
    const post = (path, form) =>
      page.request.post(BASE + path, { form, headers: { origin: BASE }, maxRedirects: 0 });
    check(
      "staging preview uses only the staging receiver",
      (await page.locator("main").innerText()).includes(destination),
    );
    const shared = { summary, destination, tool_name: "" };
    await page.getByRole("button", { name: "Forward summary to project" }).click();
    if (process.env.E2E_MAINTAINER_INTERACTIVE === "1") {
      console.log(
        `Waiting for the maintainer to mark "${summary}" done with reply "Verified staging reply" at ${destination}/admin`,
      );
      const until = Date.now() + 30 * 60_000;
      let confirmed = false;
      while (!confirmed && Date.now() < until) {
        await sql("UPDATE feedback_shares SET next_check=0 WHERE feedback_id=" + local.id);
        await post(route, shared);
        const [row] = await sql(
          "SELECT remote_status,reply FROM feedback_shares WHERE feedback_id=" + local.id,
        );
        confirmed = row?.remote_status === "done" && row.reply === "Verified staging reply";
        if (!confirmed) await new Promise((resolve) => setTimeout(resolve, 15000));
      }
      if (!confirmed) throw new Error("Timed out waiting for the staging maintainer reply");
      check("feedback app accepts the maintainer edit", confirmed);
    } else {
      if (process.env.E2E_MAINTAINER_ACCESS_JWT) {
        await ctx.addCookies([
          {
            name: "CF_Authorization",
            value: process.env.E2E_MAINTAINER_ACCESS_JWT,
            url: destination,
            secure: true,
            httpOnly: true,
          },
        ]);
        await page.goto(destination + "/admin");
      } else {
        await page.goto(BASE + "/admin/maintainer");
        await page.getByRole("button", { name: "Open maintainer inbox" }).click();
      }
      await page.waitForURL(destination + "/admin");
      const report = page.locator("article").filter({ hasText: summary });
      await report.locator("select").selectOption("done");
      await report.locator("textarea").fill("Verified staging reply");
      await report.getByRole("button", { name: "Save reply" }).click();
      check(
        "feedback app accepts the maintainer edit",
        new URL(page.url()).pathname === "/admin" &&
          (await report.locator("textarea").inputValue()) === "Verified staging reply",
      );
    }
    await sql("UPDATE feedback_shares SET next_check=0 WHERE feedback_id=" + local.id);
    await post(route, shared);
    const history = await (await page.request.get(BASE + "/feedback")).text();
    check(
      "reporter receives the deployed maintainer's reply",
      history.includes("Verified staging reply"),
    );
    await page.goto(BASE + "/admin");
  }
  const reg = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "E2E Agent",
      redirect_uris: ["http://localhost/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
  const dcr = await reg.json();
  check("DCR 201 public client", reg.status === 201 && dcr.client_id && !dcr.client_secret, dcr);
  const badReg = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }),
  });
  check("DCR rejects dangerous redirect schemes", badReg.status === 400);

  const p2 = pkce();
  const redirect = "http://localhost:53682/callback";
  const mcpAuth = {
    client_id: dcr.client_id,
    redirect_uri: redirect,
    response_type: "code",
    scope: "mcp offline_access",
    resource: MCP,
    state: "m1",
    code_challenge: p2.challenge,
    code_challenge_method: "S256",
  };
  const consentPage = await page.context().newPage();
  await consentPage.goto(`${BASE}/authorize?${new URLSearchParams(mcpAuth)}`);
  await consentPage.locator("form[action='/authorize/decision']").waitFor();
  check(
    "third-party client gets a consent screen",
    await consentPage.locator("form[action='/authorize/decision']").isVisible(),
  );
  check(
    "consent warns about a local redirect",
    (await consentPage.textContent("body")).includes("runs on your computer"),
  );
  await consentPage.close();
  const denied = await authorizeInBrowser(mcpAuth, { approve: false });
  check(
    "deny → access_denied",
    denied?.searchParams.get("error") === "access_denied",
    denied?.toString(),
  );
  const allowed = await authorizeInBrowser(mcpAuth, { approve: true });
  const mcode = allowed?.searchParams.get("code");
  check("allow → code", !!mcode, allowed?.toString());
  const noPkce = await tokenReq(
    { grant_type: "authorization_code", code: "x", client_id: dcr.client_id },
    null,
  );
  check("public client without a valid code fails", noPkce.status === 400);
  const mt = await (
    await tokenReq(
      {
        grant_type: "authorization_code",
        code: mcode,
        client_id: dcr.client_id,
        code_verifier: p2.verifier,
        redirect_uri: redirect,
        resource: MCP,
      },
      null,
    )
  ).json();
  check("MCP token issued with refresh token", !!mt.access_token && !!mt.refresh_token, mt);
  const claims = decodeJwt(mt.access_token);
  check(
    "access token audience is the MCP resource",
    claims.aud === MCP && String(claims.scope).includes("mcp"),
    claims,
  );
  check("no ID token without openid scope", !mt.id_token);

  await sql(
    `INSERT INTO apps (id, name, url, sort_order, created_at, slug) VALUES ('app-wiki', 'Wiki', 'https://wiki.example.test', 1, ${now}, 'wiki');` +
      `INSERT INTO app_grants (id, app_id, everyone, role, created_at) VALUES ('gr-wiki', 'app-wiki', 1, 'reader', ${now});`,
  );
  const oidcClient = await (
    await fetch(`${BASE}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "E2E OIDC Agent",
        redirect_uris: ["http://localhost/callback"],
        token_endpoint_auth_method: "none",
      }),
    })
  ).json();
  const p3 = pkce();
  const oidcAuth = {
    client_id: oidcClient.client_id,
    redirect_uri: redirect,
    response_type: "code",
    scope: "openid groups",
    state: "o1",
    code_challenge: p3.challenge,
    code_challenge_method: "S256",
  };
  const oidcCode = (await authorizeInBrowser(oidcAuth, { approve: true }))?.searchParams.get(
    "code",
  );
  const ot = await (
    await tokenReq(
      {
        grant_type: "authorization_code",
        code: oidcCode,
        client_id: oidcClient.client_id,
        code_verifier: p3.verifier,
        redirect_uri: redirect,
      },
      null,
    )
  ).json();
  const dcrId = ot.id_token ? decodeJwt(ot.id_token) : {};
  check(
    "third-party client gets groups but not the app inventory",
    Array.isArray(dcrId.groups) && dcrId.apps === undefined && dcrId.roles === undefined,
    JSON.stringify(dcrId),
  );

  const init = await mcpCall(mt.access_token, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "e2e", version: "0" },
  });
  check(
    "initialize negotiates 2025-11-25",
    init.body?.result?.protocolVersion === "2025-11-25",
    init.body,
  );
  const list = await mcpCall(mt.access_token, "tools/list");
  const names = (list.body?.result?.tools ?? []).map((t) => t.name);
  check(
    "tools/list includes users + execute",
    names.includes("users_list") && names.includes("execute"),
    names,
  );
  const call = await mcpCall(mt.access_token, "tools/call", { name: "users_list", arguments: {} });
  const users = JSON.parse(call.body?.result?.content?.[0]?.text ?? "[]");
  check(
    "tools/call users_list",
    users.some((u) => u.email === "bob@example.test"),
    call.body,
  );
  const created = await mcpCall(mt.access_token, "tools/call", {
    name: "groups_create",
    arguments: { name: "friends" },
  });
  check("write tool works with mcp scope", !created.body?.result?.isError, created.body);
  const exec = await mcpCall(mt.access_token, "tools/call", {
    name: "execute",
    arguments: {
      code: `return (await id.users_create({ name: "Cody Mode", email: "cody@example.test" })).enrollment_link;`,
    },
  });
  const execOut = exec.body?.result?.content?.[0]?.text ?? "";
  check(
    "execute: tool calls inside the sandbox see the issuer",
    !exec.body?.result?.isError && execOut.includes(`${BASE}/enroll#`),
    exec.body,
  );
  const sandboxed = async (code) =>
    JSON.parse(
      (await mcpCall(mt.access_token, "tools/call", { name: "execute", arguments: { code } })).body
        ?.result?.content?.[0]?.text ?? "{}",
    );
  check(
    "execute: sandbox has no network",
    (
      await sandboxed(
        `try { await fetch("https://example.com"); return "open"; } catch { return "blocked"; }`,
      )
    ).value === "blocked",
  );
  const recursion = await mcpCall(mt.access_token, "tools/call", {
    name: "execute",
    arguments: { code: `return await id.execute({ code: "1" });` },
  });
  check(
    "execute: can't call execute",
    (recursion.body?.result?.content?.[0]?.text ?? "").includes("not available inside execute"),
    recursion.body,
  );
  step("apps_connect: one-time secret pickup and per-app roles");
  const tool = async (name, args) => {
    const r = await mcpCall(mt.access_token, "tools/call", { name, arguments: args });
    return JSON.parse(r.body?.result?.content?.[0]?.text ?? "null");
  };
  const connection = {
    template: "grafana",
    base_url: "https://grafana.example.test/",
    name: "Grafana",
    groups: ["family"],
  };
  const planned = await tool("apps_connect", { ...connection, preview: true });
  check(
    "connection preview leaves the catalog untouched",
    planned?.status === "preview" &&
      !(await sql("SELECT id FROM apps WHERE name='Grafana'")).length,
  );
  const connections = await Promise.all([
    tool("apps_connect", connection),
    tool("apps_connect", connection),
  ]);
  const conn = connections.find((x) => x?.status === "created");
  check(
    "simultaneous connections share one client and one pickup",
    connections.some(
      (x) =>
        x?.status === "connected" && x.client_id === conn?.client_id && x.secret_pickup === null,
    ),
  );
  const grafanaRedirect = "https://grafana.example.test/login/generic_oauth";
  check(
    "apps_connect registers the template's redirect URI and returns a pickup",
    conn?.redirect_uris?.[0] === grafanaRedirect && conn?.secret_pickup?.token?.length === 43,
    conn,
  );
  const pick = () =>
    fetch(`${BASE}/client-secret/pickup`, {
      method: "POST",
      body: new URLSearchParams({ token: conn?.secret_pickup?.token ?? "" }),
    });
  const first = await pick();
  const grafanaSecret = await first.text();
  check("pickup returns the secret once", first.status === 200 && grafanaSecret.length === 43);
  check("pickup is single use", (await pick()).status === 404);
  check(
    "the secret never appears in the MCP result",
    !JSON.stringify(conn).includes(grafanaSecret),
  );
  await tool("grants_add", { app: conn?.app?.slug, group: "family", role: "writer" });
  const retry = await tool("apps_connect", connection);
  check(
    "retry preserves the installed credential",
    retry?.client_id === conn?.client_id && retry?.secret_pickup === null,
  );
  const why = await tool("access_explain", { user_id: "admin-1", app: conn.app.id });
  check(
    "inspector uses the linked client's actual roles",
    why.visible && why.roles.includes("writer") && why.sign_in === "Eligible",
  );
  await page.goto(BASE + "/admin/users/admin-1?tab=access&app=" + conn.app.id);
  check(
    "people view explains the same grant",
    await page
      .getByLabel("Access explanation")
      .innerText()
      .then((s) => s.includes("writer") && s.includes("family")),
  );
  const p4 = pkce();
  const grafanaAuth = {
    client_id: conn?.client_id,
    redirect_uri: grafanaRedirect,
    response_type: "code",
    scope: "openid profile email groups",
    state: "g1",
    code_challenge: p4.challenge,
    code_challenge_method: "S256",
  };
  const gcode = (await authorizeInBrowser(grafanaAuth))?.searchParams.get("code");
  const gt = await (
    await tokenReq(
      {
        grant_type: "authorization_code",
        code: gcode,
        redirect_uri: grafanaRedirect,
        code_verifier: p4.verifier,
      },
      "Basic " + Buffer.from(`${conn?.client_id}:${grafanaSecret}`).toString("base64"),
    )
  ).json();
  const gid = gt.id_token ? decodeJwt(gt.id_token) : {};
  check(
    "a connected app's token carries only its own roles, no app list",
    JSON.stringify(gid.roles) === JSON.stringify(["writer"]) && gid.apps === undefined,
    JSON.stringify(gid),
  );
  for (const g of (await tool("grants_list", { app: conn?.app?.slug })) ?? [])
    await tool("grants_remove", { grant_id: g.id });
  const refused = await page.goto(
    `${BASE}/authorize?${new URLSearchParams({ ...grafanaAuth, state: "g2" })}`,
  );
  check(
    "without a grant the connected app's sign-in is refused",
    refused?.status() === 403 &&
      (await page.textContent("body")).includes("app access was removed"),
    String(refused?.status()),
  );

  const inspectionDenied = await tool("access_explain", { user_id: "admin-1", app: conn.app.id });
  check(
    "inspector explains the denied sign-in and hidden tile",
    !inspectionDenied.visible &&
      inspectionDenied.sign_in === "app access was removed" &&
      !inspectionDenied.roles.length,
  );
  step("public sign-up: open app, contained account");
  const game = await tool("clients_create", {
    name: "Game",
    redirect_uris: ["https://game.example.test/cb"],
  });
  await tool("clients_update", { client_id: game?.id, public_signup: true });
  const members = await tool("clients_create", {
    name: "Members App",
    redirect_uris: ["https://members.example.test/cb"],
  });
  const gctx = await browser.newContext();
  const gpage = await gctx.newPage();
  const gcdp = await gctx.newCDPSession(gpage);
  await gcdp.send("WebAuthn.enable");
  await gcdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const p5 = pkce();
  const gameAuth = {
    client_id: game?.id,
    redirect_uri: "https://game.example.test/cb",
    response_type: "code",
    scope: "openid profile email groups",
    state: "pub1",
    code_challenge: p5.challenge,
    code_challenge_method: "S256",
  };
  await gpage.goto(`${BASE}/authorize?${new URLSearchParams(gameAuth)}`);
  check(
    "sign-in for a public app offers Create an account",
    await gpage.isVisible("a:has-text('Create an account')"),
  );
  await gpage.click("a:has-text('Create an account')");
  await gpage.fill("#signup-name", "Pat Player");
  const gameCallback = gpage.waitForRequest(
    (r) => new URL(r.url()).origin === "https://game.example.test",
  );
  await gpage.click("#signup-btn");
  const gameCode = new URL((await gameCallback).url()).searchParams.get("code");
  check("sign-up lands back in the app with a code", !!gameCode);
  const pt = await (
    await tokenReq(
      {
        grant_type: "authorization_code",
        code: gameCode,
        redirect_uri: "https://game.example.test/cb",
        code_verifier: p5.verifier,
      },
      "Basic " + Buffer.from(`${game?.id}:${game?.secret}`).toString("base64"),
    )
  ).json();
  const pid = pt.id_token ? decodeJwt(pt.id_token) : {};
  check(
    "a public account's token has its name and the public group, and no email",
    pid.name === "Pat Player" &&
      Array.isArray(pid.groups) &&
      pid.groups.includes("public") &&
      pid.email === undefined &&
      pid.email_verified === undefined &&
      pid.preferred_username === undefined,
    JSON.stringify(pid),
  );
  const membersAuth = new URLSearchParams({
    client_id: members?.id,
    redirect_uri: "https://members.example.test/cb",
    response_type: "code",
    scope: "openid",
    code_challenge: p5.challenge,
    code_challenge_method: "S256",
  });
  const memberPage = await gctx.newPage();
  const refusedPub = await memberPage.goto(`${BASE}/authorize?${membersAuth}`);
  check(
    "a public account is refused at a members-only app",
    refusedPub?.status() === 403 && (await memberPage.textContent("body")).includes("members only"),
    String(refusedPub?.status()),
  );
  const closedSignup = await fetch(`${BASE}/webauthn/signup/options`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Mallory", next: `/authorize?${membersAuth}` }),
  });
  check("sign-up is refused for a members-only app", closedSignup.status === 403);
  const pub = ((await tool("users_list", {})) ?? []).find((u) => u.name === "Pat Player");
  check("users_list marks the account public", pub?.public === true, JSON.stringify(pub));
  const promote = await mcpCall(mt.access_token, "tools/call", {
    name: "users_set_admin",
    arguments: { user_id: pub?.id, is_admin: true },
  });
  check("a public account can't be made admin", promote.body?.result?.isError === true);
  await tool("users_make_member", { user_id: pub?.id, email: "pat@example.test" });
  const promoted = await memberPage.request.get(`${BASE}/authorize?${membersAuth}`, {
    maxRedirects: 0,
  });
  const memberCallback = new URL(promoted.headers().location);
  check(
    "after Make member the same account is admitted",
    promoted.status() === 302 &&
      memberCallback.origin === "https://members.example.test" &&
      !!memberCallback.searchParams.get("code"),
  );
  await gctx.close();

  await sql(
    `INSERT INTO mcp_calls (tool_name, started_at, duration_ms, success) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200) SELECT 'percentile_probe', ${Math.floor(Date.now() / 1000)}, i, 1 FROM n`,
  );
  const metrics = await mcpCall(mt.access_token, "tools/call", {
    name: "metrics_summary",
    arguments: {},
  });
  const probe = (JSON.parse(metrics.body?.result?.content?.[0]?.text ?? "{}").per_tool ?? []).find(
    (t) => t.tool === "percentile_probe",
  );
  check(
    "metrics_summary percentiles cover every call, not the fastest 1000",
    probe?.calls === 1200 && probe?.latency_ms?.p50 === 601 && probe?.latency_ms?.p95 === 1141,
    probe,
  );
  const modern = await mcpCall(
    mt.access_token,
    "tools/call",
    { name: "groups_list", arguments: {} },
    { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "wrong" },
  );
  check(
    "2026-07-28: header/body mismatch → -32020",
    modern.status === 400 && modern.body?.error?.code === -32020,
    modern.body,
  );
  const notif = await fetch(MCP, {
    method: "POST",
    headers: { authorization: `Bearer ${mt.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  check("notifications → 202", notif.status === 202);
  const xo = await mcpCall(
    mt.access_token,
    "tools/list",
    {},
    { origin: "https://evil.example.test" },
  );
  check("browser cross-origin MCP call refused", xo.status === 403);

  step("refresh token rotation + reuse detection");
  const r1 = await (
    await tokenReq(
      { grant_type: "refresh_token", refresh_token: mt.refresh_token, client_id: dcr.client_id },
      null,
    )
  ).json();
  check("refresh rotates", !!r1.refresh_token && r1.refresh_token !== mt.refresh_token, r1);
  const reused = await tokenReq(
    { grant_type: "refresh_token", refresh_token: mt.refresh_token, client_id: dcr.client_id },
    null,
  );
  check("replaying a rotated refresh token fails", reused.status === 400);
  const afterReuse = await tokenReq(
    { grant_type: "refresh_token", refresh_token: r1.refresh_token, client_id: dcr.client_id },
    null,
  );
  check("…and revokes the whole family", afterReuse.status === 400);

  step("revoking consent kills the grant");
  {
    const p3 = pkce();
    const a3 = await authorizeInBrowser({ ...mcpAuth, code_challenge: p3.challenge });
    check("remembered consent: no second prompt", !!a3?.searchParams.get("code"), a3?.toString());
    const t3 = await (
      await tokenReq(
        {
          grant_type: "authorization_code",
          code: a3?.searchParams.get("code"),
          client_id: dcr.client_id,
          code_verifier: p3.verifier,
          redirect_uri: redirect,
        },
        null,
      )
    ).json();
    await page.goto(`${BASE}/account#connected`);
    let nativeDialog = false;
    const onNative = (d) => {
      nativeDialog = true;
      void d.dismiss();
    };
    page.on("dialog", onNative);
    const revoke = "form[action='/account/grants/revoke'] button";
    await page.click(revoke);
    await page.waitForSelector("#confirm-dialog[open]");
    check("confirmation is the styled dialog, not window.confirm", !nativeDialog);
    check(
      "confirm dialog names the action",
      (await page.textContent("#confirm-title"))?.startsWith("Disconnect") &&
        (await page.textContent("#confirm-ok"))?.trim().length > 0,
    );
    await page.click("#confirm-dialog [data-close]");
    await page.waitForSelector("#confirm-dialog", { state: "hidden" });
    check("cancel keeps the grant", !!(await page.$(revoke)));
    await page.click(revoke);
    await page.waitForSelector("#confirm-dialog[open]");
    await Promise.all([page.waitForNavigation(), page.click("#confirm-ok")]);
    page.off("dialog", onNative);
    const after = await tokenReq(
      { grant_type: "refresh_token", refresh_token: t3.refresh_token, client_id: dcr.client_id },
      null,
    );
    check("refresh fails after the user disconnects the app", after.status === 400);
    const old = mt.access_token;
    check(
      "disconnect rejects the issued access token",
      (await mcpCall(old, "tools/list")).status === 401,
    );
    const reconnected = await authorizeInBrowser(mcpAuth, { approve: true });
    const fresh = await (
      await tokenReq(
        {
          grant_type: "authorization_code",
          code: reconnected?.searchParams.get("code"),
          client_id: dcr.client_id,
          code_verifier: p2.verifier,
          redirect_uri: redirect,
        },
        null,
      )
    ).json();
    mt.access_token = fresh.access_token;
    check(
      "reconnected assistant can list tools",
      (await mcpCall(mt.access_token, "tools/list")).status === 200,
    );
    check(
      "reconnect leaves the old token revoked",
      (await mcpCall(old, "tools/list")).status === 401,
    );
  }

  step("API tokens");
  {
    await sql("UPDATE sessions SET step_up_at = step_up_at - 3600 WHERE step_up_at IS NOT NULL");
    await page.goto(`${BASE}/admin/tokens`);
    await page.click("button[data-open='new-token']");
    await page.fill("#new-token input[name=name]", "read bot");
    await page.click("#new-token button[type=submit]");
    await page.waitForURL(/\/login\?reauth=1/, { timeout: 15000 }).catch(() => {});
    check(
      "a sensitive admin action without a recent recheck asks for the passkey",
      page.url().includes("reauth=1") && page.url().includes(encodeURIComponent("/admin/tokens")),
      page.url(),
    );
    await page.click("#passkey-btn", { timeout: 3000 }).catch(() => {});
    await page.waitForURL(`${BASE}/admin/tokens`, { timeout: 15000 }).catch(() => {});
    check("…and comes back to the page", new URL(page.url()).pathname === "/admin/tokens");
    await page.click("button[data-open='new-token']");
    await page.fill("#new-token input[name=name]", "read bot");
    await page.click("#new-token button[type=submit]");
    await page.waitForLoadState();
    const ro = await page.getAttribute("[data-copy]", "data-copy");
    check("read-only token minted (eidp_ prefix)", !!ro?.startsWith("eidp_"), ro);
    const read = await mcpCall(ro, "tools/call", { name: "users_list", arguments: {} });
    check("read tool allowed", read.status === 200 && !read.body?.result?.isError);
    const write = await mcpCall(ro, "tools/call", {
      name: "groups_create",
      arguments: { name: "nope" },
    });
    check(
      "write tool → 403 insufficient_scope step-up",
      write.status === 403 && (write.www ?? "").includes("insufficient_scope"),
      write,
    );
    const feedback = await mcpCall(ro, "tools/call", {
      name: "feedback_submit",
      arguments: {
        kind: "idea",
        summary: "Make tool status clearer",
        idempotency_key: "readonly-report",
      },
    });
    check(
      "read-only credential can file local feedback",
      !!feedback.body?.result?.structuredContent?.id,
    );
    const inbox = await mcpCall(ro, "tools/call", { name: "feedback_inbox", arguments: {} });
    check("read-only credential cannot read the full inbox", inbox.status === 403);
    const recentAudit = await tool("audit_query", { limit: 1 });
    check(
      "audit query honors the requested limit",
      recentAudit?.length === 1 && !!recentAudit[0].at,
    );
    const listed = await mcpCall(ro, "tools/list");
    check(
      "read-only tools/list hides write tools",
      !(listed.body?.result?.tools ?? []).some((t) => t.name === "groups_create"),
    );
  }

  step("CIMD (claude.ai-hosted metadata document)");
  if (process.env.E2E_OFFLINE) {
    console.log("  skip (E2E_OFFLINE)");
  } else {
    const cimdId = "https://claude.ai/oauth/claude-code-client-metadata";
    const p4 = pkce();
    await page.goto(
      `${BASE}/authorize?${new URLSearchParams({ client_id: cimdId, redirect_uri: "http://localhost:40123/callback", response_type: "code", scope: "mcp", resource: MCP, code_challenge: p4.challenge, code_challenge_method: "S256" })}`,
    );
    const body = await page.textContent("body");
    check(
      "CIMD client resolves and shows its publisher",
      body.includes("claude.ai") && body.includes("Claude Code"),
      body.slice(0, 400),
    );
    const bad = await fetch(
      `${BASE}/authorize?${new URLSearchParams({ client_id: cimdId, redirect_uri: "https://evil.example.test/cb", response_type: "code", scope: "mcp", code_challenge: p4.challenge, code_challenge_method: "S256" })}`,
      { redirect: "manual" },
    );
    check("CIMD client can't use an unlisted redirect", bad.status === 400);
  }

  step("audit trail");
  {
    const events = (await sql("SELECT DISTINCT event FROM audit_log")).map((r) => r.event);
    for (const e of [
      "PASSKEY_REGISTERED",
      "SIGN_IN",
      "CLIENT_CREATED",
      "CLIENT_REGISTERED",
      "CONSENT_GRANTED",
      "CONSENT_DENIED",
      "REFRESH_REUSE_DETECTED",
      "CONSENT_REVOKED",
    ]) {
      check(`audited: ${e}`, events.includes(e));
    }
    const csv = await page.request.get(`${BASE}/admin/audit.csv`);
    check("audit CSV export", csv.status() === 200 && (await csv.text()).startsWith("time,event"));
  }

  step("maintenance cron");
  if (instance.remote) {
    console.log("  skip (local-only trigger; check the :17 run in Workers Logs)");
  } else {
    const r = await fetch(`${BASE}/cdn-cgi/local/scheduled`);
    check("scheduled handler runs", r.ok, String(r.status));
  }

  step("instance settings");
  await stepUp("/admin/settings");
  {
    const setting = async (key) =>
      (await sql(`SELECT value FROM instance_settings WHERE key = '${key}'`))[0]?.value ?? null;
    const saveSettings = () =>
      Promise.all([
        page.waitForNavigation(),
        page.click("form[action='/admin/settings'] button[type=submit]"),
      ]);
    await page.goto(`${BASE}/admin/settings`);
    await page.fill("input[name=name]", "Renamed ID");
    await saveSettings();
    check("rename applies across the app", (await page.title()).endsWith("Renamed ID"));
    let renamedEverywhere = false;
    for (let i = 0; i < 30 && !renamedEverywhere; i++) {
      renamedEverywhere = (await (await fetch(`${BASE}/login`)).text()).includes("Renamed ID");
      if (!renamedEverywhere) await new Promise((r) => setTimeout(r, 500));
    }
    check("sign-in page shows the new name within the cache window", renamedEverywhere);
    await page.request.post(`${BASE}/admin/settings`, { form: { name: "   ", accent: "indigo" } });
    check("a blank name is refused", (await setting("instance_name")) === "Renamed ID");
    await page.goto(`${BASE}/admin/settings`);
    await page.fill("input[name=name]", "E2E Identity");
    await saveSettings();

    await page.goto(`${BASE}/admin/settings/cloudflare`);
    check(
      "Cloudflare card offers to connect",
      !!(await page.$("#cloudflare form[action='/admin/settings/cloudflare']")),
    );
    if (!process.env.E2E_OFFLINE) {
      await page.fill("#cloudflare input[name=token]", "e2eNotARealCloudflareToken0123456789abcd");
      await page.fill("#cloudflare input[name=accountId]", "0123456789abcdef0123456789abcdef");
      await Promise.all([page.waitForNavigation(), page.click("#cloudflare button[type=submit]")]);
      check(
        "a token Cloudflare rejects is not saved",
        (await setting("cf_api_token")) === null &&
          ((await page.getAttribute("body", "data-flash")) ?? "").includes("Cloudflare rejected"),
      );
    }
    await sql(
      "INSERT INTO instance_settings (key, value, updated_at) VALUES ('cf_api_token', 'seeded-token-value-0123456789', 0), ('cf_account_id', 'fedcba9876543210fedcba9876543210', 0)",
    );
    await page.goto(`${BASE}/admin/settings/cloudflare`);
    const card = (await page.textContent("#cloudflare")) ?? "";
    check(
      "a saved connection shows as connected, never the token",
      card.includes("fedcba9876543210fedcba9876543210") &&
        !card.includes("seeded-token-value") &&
        !(await page.content()).includes("seeded-token-value"),
    );
    await page.request.post(`${BASE}/admin/settings/cloudflare/revoke`, { form: { on: "1" } });
    check(
      "Access revocation is refused with a token saved in settings",
      (await setting("cf_access_revoke")) === null,
    );
    await page.goto(`${BASE}/admin/settings/cloudflare`);
    await page.click("form[action='/admin/settings/cloudflare/remove'] button");
    await page.waitForSelector("#confirm-dialog[open]");
    await Promise.all([page.waitForNavigation(), page.click("#confirm-ok")]);
    check(
      "disconnect clears the stored credentials",
      (await setting("cf_api_token")) === null && (await setting("cf_account_id")) === null,
    );
  }

  step("email");
  if (!instance.remote) {
    await stepUp("/admin/settings/email");
    check(
      "with a binding but no sender, email asks for one",
      (await page.textContent(".settings-nav")).includes("Not set up") ||
        (await page.textContent("body")).includes("Needs a sender"),
    );
    await page.fill("input[name=from]", "id@example.test");
    await page.check("input[name=enabled]", { force: true });
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action='/admin/settings/email'] button[type=submit]"),
    ]);
    check("email shows as sending", (await page.textContent(".settings-nav")).includes("On"));
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action='/admin/settings/email/test'] button[type=submit]"),
    ]);
    const flash = await page.getAttribute("body", "data-flash");
    const test = await waitForMail((m) => m.subject.startsWith("Test email from"));
    check(
      "a test email goes to the admin, from the configured sender",
      test?.to.includes("ada@example.test") &&
        test?.from.includes("id@example.test") &&
        test?.text.includes("Email works"),
      { test, flash },
    );
  }

  step("invites by email");
  if (!instance.remote) {
    const tokenIn = (mail) => mail?.text.match(/\/enroll#([A-Za-z0-9_-]{43})/)?.[1] ?? null;
    await stepUp("/admin/users");
    await page.click("[data-open='invite']");
    await page.fill("#invite input[name=name]", "Mailed Person");
    await page.fill("#invite input[name=email]", "mailed@example.test");
    check(
      "the invite dialog offers to email it",
      await page.isChecked("#invite input[name=sendEmail]"),
    );
    await Promise.all([page.waitForNavigation(), page.click("#invite button[type=submit]")]);
    check(
      "the reveal page says it was emailed",
      (await page.textContent("body")).includes("Emailed to"),
      await page.locator("body").evaluate((el) => {
        const flash = el.getAttribute("data-flash");
        return (
          [
            "Enter a valid email address.",
            "A user with that email already exists.",
            "Confirm it's you with your passkey, then try that again.",
          ].find((v) => v === flash) ?? (flash ? "Other notification" : "No notification")
        );
      }),
    );
    await page.evaluate(() => {
      Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: () => Promise.reject(new DOMException("Permission denied", "NotAllowedError")),
        },
        configurable: true,
      });
    });
    await page.getByRole("button", { name: "Share…" }).click();
    check(
      "a blocked clipboard gives the operator a manual fallback",
      await page.getByRole("alert").filter({ hasText: "copy it manually" }).isVisible(),
    );
    const first = tokenIn(await waitForMail((m) => m.to.includes("mailed@example.test")));
    check(
      "the invite email carries a working link",
      !!first && (await enrollmentStatus(first)) === 200,
    );
    await page.goto(`${BASE}/admin/users/invites`);
    check(
      "pending invites lists the person",
      (await page.textContent("body")).includes("mailed@example.test"),
    );
    const before = instance.outbox().length;
    await Promise.all([page.waitForNavigation(), page.click("form[action$='/resend'] button")]);
    const resent = await waitForMail((m) => m.to.includes("mailed@example.test"), before);
    const second = tokenIn(resent);
    check(
      "resending emails a new link and retires the old one",
      !!second &&
        second !== first &&
        (await enrollmentStatus(second)) === 200 &&
        (await enrollmentStatus(first)) === 400,
    );
    await page.goto(`${BASE}/admin/users/invites`);
    await page.click("form[action$='/revoke'] button");
    await page.waitForSelector("#confirm-dialog[open]");
    await Promise.all([page.waitForNavigation(), page.click("#confirm-ok")]);
    check("revoking kills the link", (await enrollmentStatus(second)) === 400);
    await page.click("[data-open='bulk-invite']");
    await page.fill(
      "#bulk-invite textarea[name=people]",
      "Bulk One <bulk1@example.test>\nbulk2@example.test, Bulk Two\nno address here",
    );
    await Promise.all([page.waitForNavigation(), page.click("#bulk-invite button[type=submit]")]);
    const bulkPage = (await page.textContent("body")) ?? "";
    check(
      "bulk invite creates and emails each person and reports the bad line",
      bulkPage.includes("2 invited") &&
        bulkPage.includes("No email address") &&
        !!(await waitForMail((m) => m.to.includes("bulk2@example.test"))),
      bulkPage.slice(0, 300),
    );
  }

  step("self-service email change");
  if (!instance.remote) {
    await page.goto(`${BASE}/admin/settings/email`);
    await page.check("input[name=selfEmailChange]", { force: true });
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action='/admin/settings/email/people'] button[type=submit]"),
    ]);
    await stepUp("/account");
    await page.fill(".email-change input[name=email]", "ada.new@example.test");
    await Promise.all([page.waitForNavigation(), page.click(".email-change button[type=submit]")]);
    const confirm = await waitForMail((m) => m.to.includes("ada.new@example.test"));
    const link = confirm?.text.match(/(http\S+\/account\/email\/confirm#[A-Za-z0-9_-]{43})/)?.[1];
    check("the new address gets a confirmation link", !!link, confirm);
    const stillOld = (await sql("SELECT email FROM users WHERE id = 'admin-1'"))[0]?.email;
    check("nothing changes until it's opened", stillOld === "ada@example.test", stillOld);
    await page.goto(link ?? `${BASE}/`);
    await Promise.all([page.waitForNavigation(), page.click("form[data-fragment-token] button")]);
    const now = (await sql("SELECT email FROM users WHERE id = 'admin-1'"))[0]?.email;
    check("confirming switches the email", now === "ada.new@example.test", now);
    check(
      "the old address is told",
      !!(await waitForMail(
        (m) => m.to.includes("ada@example.test") && m.subject.includes("email was changed"),
      )),
    );
    await page.goto("about:blank");
    await page.goto(link ?? `${BASE}/`);
    await Promise.all([page.waitForNavigation(), page.click("form[data-fragment-token] button")]);
    check("the link works once", (await page.textContent("h1"))?.includes("Couldn't"));
    await sql("UPDATE users SET email = 'ada@example.test' WHERE id = 'admin-1'");
  }

  step("sign-in help, alerts and webhooks");
  if (!instance.remote) {
    const received = [];
    const hookServer = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.end("ok");
      });
    });
    await new Promise((r) => hookServer.listen(0, "127.0.0.1", r));
    const hookUrl = `http://localhost:${hookServer.address().port}/hook`;
    const hookEvent = async (event) => {
      for (let i = 0; i < 40; i++) {
        const hit = received.find((r) => r.body.includes(`"event":"${event}"`));
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 100));
      }
      return null;
    };
    await stepUp("/admin/settings/notifications");
    await page.fill("form[action$='/webhooks'] input[name=name]", "Receiver");
    await page.fill("form[action$='/webhooks'] input[name=url]", hookUrl);
    await page.check("form[action$='/webhooks'] input[name=sign]");
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/webhooks'] button[type=submit]"),
    ]);
    await Promise.all([page.waitForNavigation(), page.click("form[action$='/test'] button")]);
    const test = await hookEvent("WEBHOOK_TEST");
    const secret = (await sql("SELECT secret FROM webhooks"))[0]?.secret;
    check(
      "a webhook test arrives, signed with the webhook's secret",
      !!test &&
        !!secret &&
        test.headers["x-edge-idp-signature"] ===
          `sha256=${createHmac("sha256", secret).update(test.body).digest("hex")}`,
    );
    await page.check("form[action$='/alerts'] input[name=emailAdmins]", { force: true });
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/alerts'] button[type=submit]"),
    ]);
    await page.goto(`${BASE}/admin/settings/sign-in`);
    await page.check("input[name=recoveryMode][value=approval]");
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/recovery'] button[type=submit]"),
    ]);
    await sql(
      `INSERT INTO users (id, created_at, name, email, is_admin, updated_at) VALUES ('rec-1', ${now}, 'Rita Recover', 'rita@example.test', 0, ${now})`,
    );
    const anon = await browser.newContext();
    const ap = await anon.newPage();
    await ap.goto(`${BASE}/login`);
    check("sign-in offers help when recovery is on", await ap.isVisible("a[href='/recover']"));
    const ask = async (email) => {
      await ap.goto(`${BASE}/recover`);
      await ap.fill("input[name=email]", email);
      await Promise.all([ap.waitForNavigation(), ap.click("button[type=submit]")]);
      return (await ap.textContent("h1")) ?? "";
    };
    const unknown = await ask("nobody@example.test");
    const known = await ask("rita@example.test");
    check("the answer is the same for unknown and known addresses", unknown === known, {
      unknown,
      known,
    });
    const pending = await sql("SELECT status FROM recovery_requests WHERE user_id = 'rec-1'");
    check("approval mode records a request", pending[0]?.status === "pending", pending);
    check("…alerts the webhook", !!(await hookEvent("RECOVERY_REQUESTED")));
    check(
      "…and emails admins",
      !!(await waitForMail(
        (m) => m.to.includes("ada@example.test") && m.subject.includes("Asked for help"),
      )),
    );
    await page.goto(`${BASE}/admin`);
    check(
      "the overview says someone needs help",
      (await page.textContent("body")).includes("needs help signing in"),
    );
    await page.goto(`${BASE}/admin/users/recovery`);
    await page.click("form[action$='/approve'] button");
    await page.waitForSelector("#confirm-dialog[open]");
    await Promise.all([page.waitForNavigation(), page.click("#confirm-ok")]);
    const recMail = await waitForMail(
      (m) => m.to.includes("rita@example.test") && m.subject.includes("Add a passkey"),
    );
    const recToken = recMail?.text.match(/\/enroll#([A-Za-z0-9_-]{43})/)?.[1];
    const status = recToken ? await enrollmentStatus(recToken) : 0;
    const lifetime = recToken
      ? (
          await sql(
            `SELECT expires_at-created_at AS seconds FROM enrollment_tokens WHERE token_hash='${sha256Hex(recToken)}'`,
          )
        )[0]?.seconds
      : 0;
    check(
      "approving emails a working one-hour link",
      status === 200 && lifetime >= 3600 && lifetime <= 3601,
      { status, lifetime },
    );
    await page.goto(`${BASE}/admin/settings/sign-in`);
    await page.check("input[name=recoveryMode][value=auto]");
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/recovery'] button[type=submit]"),
    ]);
    const before = instance.outbox().length;
    await ask("rita@example.test");
    check(
      "automatic mode emails a member directly",
      !!(await waitForMail((m) => m.to.includes("rita@example.test"), before)),
    );
    await ask("ada@example.test");
    const adminAsk = await sql(
      "SELECT status FROM recovery_requests WHERE user_id = 'admin-1' AND status = 'pending'",
    );
    check("…but an admin's request still waits for another admin", adminAsk.length === 1);
    await sql("DELETE FROM recovery_requests");
    await anon.close();
    await tool("users_set_admin", { user_id: "rec-1", is_admin: true });
    check(
      "the person is told when they become an admin",
      !!(await waitForMail(
        (m) => m.to.includes("rita@example.test") && m.subject.includes("now an admin"),
      )),
    );
    await tool("users_set_admin", { user_id: "rec-1", is_admin: false });
    await page.goto(`${BASE}/admin/settings/sign-in`);
    await page.check("input[name=recoveryMode][value=off]");
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/recovery'] button[type=submit]"),
    ]);
    hookServer.close();
  }

  step("email sign-in links and per-app policy");
  if (!instance.remote) {
    await stepUp("/admin/settings/sign-in");
    await page.check("input[name=magicLinks]", { force: true });
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/email-links'] button[type=submit]"),
    ]);
    const mailed = (await sql("SELECT id FROM users WHERE email = 'mailed@example.test'"))[0]?.id;
    await sql(
      `INSERT OR IGNORE INTO group_members (group_id, user_id, created_at) SELECT id, '${mailed}', 0 FROM groups WHERE name = 'family'`,
    );
    const mctx = await browser.newContext();
    const mp = await mctx.newPage();
    const askLink = async (email) => {
      await mp.goto(`${BASE}/login`);
      await mp.click("summary:has-text('Email me a sign-in link')");
      await mp.fill("form[action='/login/email'] input[name=email]", email);
      await Promise.all([
        mp.waitForNavigation(),
        mp.click("form[action='/login/email'] button[type=submit]"),
      ]);
    };
    const before = instance.outbox().length;
    await askLink("ada@example.test");
    await askLink("mailed@example.test");
    const linkMail = await waitForMail((m) => m.subject.startsWith("Sign in to"), before);
    check(
      "only the member gets a link, never an admin",
      linkMail?.to.includes("mailed@example.test") &&
        !instance
          .outbox()
          .slice(before)
          .some((m) => m.to.includes("ada@example.test") && m.subject.startsWith("Sign in to")),
      linkMail,
    );
    const link = linkMail?.text.match(/(http\S+\/login\/link#[A-Za-z0-9_-]{43})/)?.[1];
    await mp.goto(link ?? `${BASE}/`);
    await Promise.all([mp.waitForNavigation(), mp.click("form[data-fragment-token] button")]);
    check(
      "the link shows whose account it signs in to",
      (await mp.textContent("h1"))?.includes("Mailed Person"),
    );
    await Promise.all([mp.waitForNavigation(), mp.click("button[type=submit]")]);
    const method = (await sql(`SELECT method FROM sessions WHERE user_id = '${mailed}'`))[0]
      ?.method;
    check("signing in makes an email-method session", method === "email", method);
    check(
      "the person is told about the email sign-in",
      !!(await waitForMail(
        (m) => m.to.includes("mailed@example.test") && m.subject.includes("email link"),
      )),
    );
    const p6 = pkce();
    let captured = null;
    mp.on("request", (r) => {
      const u = new URL(r.url());
      if (u.origin === "https://app.example.test") captured = u;
    });
    const authz = (extra = {}) =>
      `${BASE}/authorize?${new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: "https://app.example.test/callback",
        response_type: "code",
        scope: "openid",
        code_challenge: p6.challenge,
        code_challenge_method: "S256",
        ...extra,
      })}`;
    await mp.goto(authz()).catch(() => {});
    for (let i = 0; i < 50 && !captured; i++) await mp.waitForTimeout(100);
    const otp = await (
      await tokenReq({
        grant_type: "authorization_code",
        code: captured?.searchParams.get("code") ?? "",
        redirect_uri: "https://app.example.test/callback",
        code_verifier: p6.verifier,
      })
    ).json();
    check(
      "apps see an email sign-in as amr otp",
      JSON.stringify(otp.id_token ? decodeJwt(otp.id_token).amr : null) === '["otp"]',
      otp,
    );
    await tool("clients_sign_in_policy", { client_id: CLIENT_ID, require_passkey: true });
    captured = null;
    await settledGoto(mp, "about:blank");
    await settledGoto(mp, authz()).catch(() => {});
    check(
      "an app that requires a passkey sends an email sign-in back to sign in",
      new URL(mp.url()).pathname === "/login" && mp.url().includes("reauth=1") && !captured,
      mp.url(),
    );
    await tool("clients_sign_in_policy", { client_id: CLIENT_ID, require_passkey: false });
    await settledGoto(mp, "about:blank");
    await settledGoto(mp, link ?? `${BASE}/`);
    await Promise.all([mp.waitForNavigation(), mp.click("form[data-fragment-token] button")]);
    check("a sign-in link works once", (await mp.textContent("h1"))?.includes("expired"));
    await mctx.close();
    await page.goto(`${BASE}/admin/settings/sign-in`);
    await page.uncheck("input[name=magicLinks]", { force: true });
    await Promise.all([
      page.waitForNavigation(),
      page.click("form[action$='/email-links'] button[type=submit]"),
    ]);
  }

  step("back-channel logout");
  if (!instance.remote) {
    const posts = [];
    const bc = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        posts.push({ type: req.headers["content-type"], body });
        res.statusCode = posts.length === 1 ? 503 : 200;
        res.end("ok");
      });
    });
    await new Promise((r) => bc.listen(0, "127.0.0.1", r));
    const disc = await (await fetch(`${BASE}/.well-known/openid-configuration`)).json();
    check(
      "discovery advertises back-channel logout",
      disc.backchannel_logout_supported === true &&
        disc.backchannel_logout_session_supported === false,
    );
    await tool("clients_sign_in_policy", {
      client_id: CLIENT_ID,
      backchannel_logout_uri: `http://localhost:${bc.address().port}/bc`,
    });
    const mailed = (await sql("SELECT id FROM users WHERE email = 'mailed@example.test'"))[0]?.id;
    const signedIn = (
      await sql(`SELECT COUNT(*) AS n FROM client_signins WHERE user_id = '${mailed}'`)
    )[0]?.n;
    check("a code redemption records the app sign-in", signedIn >= 1, signedIn);
    await tool("users_sign_out", { user_id: mailed });
    for (let i = 0; i < 40 && !posts.length; i++) await new Promise((r) => setTimeout(r, 100));
    const lt = new URLSearchParams(posts[0]?.body ?? "").get("logout_token");
    let claims = null;
    let header = null;
    if (lt) {
      const v = await jwtVerify(lt, JWKS, { issuer: BASE, audience: CLIENT_ID });
      claims = v.payload;
      header = v.protectedHeader;
    }
    check(
      "signing someone out everywhere posts a verified logout token to the app",
      posts[0]?.type?.startsWith("application/x-www-form-urlencoded") &&
        header?.typ === "logout+jwt" &&
        claims?.sub === mailed &&
        !!claims?.events?.["http://schemas.openid.net/event/backchannel-logout"] &&
        claims?.nonce === undefined,
      { header, claims },
    );
    const receipt = async () =>
      (
        await sql(
          `SELECT status,attempts FROM logout_deliveries WHERE user_id='${mailed}' AND client_id='${CLIENT_ID}' ORDER BY created_at DESC LIMIT 1`,
        )
      )[0];
    check("temporary logout failure is queued", (await receipt())?.status === "Pending");
    await sql(`UPDATE logout_deliveries SET due=0 WHERE user_id='${mailed}' AND status='Pending'`);
    await fetch(BASE + "/cdn-cgi/local/scheduled");
    for (let i = 0; i < 30 && (await receipt())?.status !== "Acknowledged"; i++)
      await new Promise((r) => setTimeout(r, 100));
    check(
      "cron retries logout and records the app receipt",
      (await receipt())?.status === "Acknowledged" && posts.length === 2,
    );
    const left = (
      await sql(`SELECT COUNT(*) AS n FROM client_signins WHERE user_id = '${mailed}'`)
    )[0]?.n;
    check("…and forgets the app sign-ins", left === 0, left);
    await tool("clients_sign_in_policy", { client_id: CLIENT_ID, backchannel_logout_uri: "" });
    bc.close();
  }

  step("backup and restore");
  if (!instance.remote) {
    await stepUp("/admin/settings/backup");
    await sql(
      `INSERT INTO groups (id, name, description, created_at) VALUES ('g-restore', 'restore-me', 'from backup', ${now})`,
    );
    await tool("grants_add", { app: conn.app.id, user_id: "admin-1", role: "reader" });
    const res = await page.request.post(`${BASE}/admin/settings/backup/export`);
    const backup = await res.json();
    check(
      "the backup has people, passkeys and groups, but no sessions or Cloudflare token",
      backup.format === "edge-idp-backup" &&
        backup.tables.users.some((u) => u.id === "admin-1") &&
        backup.tables.groups.some((g) => g.name === "restore-me") &&
        typeof backup.tables.webauthn_credentials[0]?.public_key?.$b64 === "string" &&
        !("sessions" in backup.tables) &&
        !backup.tables.instance_settings.some((r) => r.key === "cf_api_token"),
    );
    await sql("DELETE FROM groups WHERE id = 'g-restore'");
    const preview = await page.request.post(BASE + "/admin/settings/backup/preview", {
      multipart: {
        file: {
          name: "backup.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(backup)),
        },
      },
    });
    check(
      "restore preview predicts changes without writing",
      (await preview.text()).includes("Restore preview") &&
        !(await sql("SELECT id FROM groups WHERE id='g-restore'")).length,
    );
    const restored = await page.request.post(`${BASE}/admin/settings/backup/import`, {
      multipart: {
        file: {
          name: "backup.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(backup)),
        },
      },
    });
    const back = await sql("SELECT name FROM groups WHERE id = 'g-restore'");
    check("restoring brings the group back", restored.ok && back[0]?.name === "restore-me", back);
    const admins = (await sql("SELECT COUNT(*) AS n FROM users WHERE id = 'admin-1'"))[0]?.n;
    check("…and leaves existing people alone", admins === 1);
    const currentKeys = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
    await restoreDrill(browser, backup, currentKeys.credentials, conn, grafanaSecret);
    check("fresh database accepts restored passkey and authorizes restored Grafana", true);
  }

  step("feedback + update notice");
  {
    if (!instance.remote) {
      const stamped = (
        await sql("SELECT value FROM instance_settings WHERE key = 'upstream_checked_at'")
      )[0]?.value;
      check("cron ran the daily update check", Number(stamped) > 0, String(stamped));
      if (!process.env.E2E_OFFLINE) {
        const seen = (
          await sql("SELECT value FROM instance_settings WHERE key = 'upstream_version'")
        )[0]?.value;
        check("…and recorded upstream's version", /^\d+\.\d+\.\d+/.test(seen ?? ""), String(seen));
      }
    }
    await page.goto(`${BASE}/admin/settings/about`);
    const bug = await page.getAttribute("#about a[href*='template=bug.yml']", "href");
    const version = (await page.textContent("#about .badge.mono"))?.replace(/^v/, "");
    check(
      "About shows the version and a pre-filled bug link",
      !!version && !!bug && new URL(bug).searchParams.get("version") === version,
      { bug, version },
    );
    check(
      "feature link goes upstream",
      !!(await page.$(
        "#about a[href^='https://github.com/tannerwj/edge-idp/issues/new?template=feature.yml']",
      )),
    );
    await sql(
      "INSERT INTO instance_settings (key, value, updated_at) VALUES ('upstream_version', '999.0.0', 0) ON CONFLICT(key) DO UPDATE SET value = '999.0.0'",
    );
    await page.goto(`${BASE}/admin`);
    check(
      "overview says a newer version is out",
      (await page.textContent("body")).includes("v999.0.0 is available"),
    );
    await page.goto(`${BASE}/admin/settings/about`);
    check(
      "settings links to how to update",
      !!(await page.$("#about a[href$='DEPLOY.md#staying-up-to-date']")),
    );
  }

  check("no uncaught browser errors", pageErrors.length === 0, pageErrors);
} catch (e) {
  failures++;
  console.error("Last main-page navigation", lastNavigation);
  if (e instanceof Error)
    console.error(e.stack?.split("\n").find((line) => line.includes("full.mjs:")));
  console.error(`  FAIL [${section}] threw:`, e instanceof Error ? e.name : "unknown error");
} finally {
  await browser.close();
  await instance.stop();
}

const EXPECTED_ERRORS = ["execute is not available inside execute"];
const serverErrors = instance
  .log()
  .split("\n")
  .filter((l) => /ERROR|Uncaught/.test(l) && !EXPECTED_ERRORS.some((e) => l.includes(e)));
if (serverErrors.length) {
  console.error("\nserver log contained errors:\n" + serverErrors.slice(0, 20).join("\n"));
  failures++;
}
console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
process.exit(failures ? 1 : 0);
