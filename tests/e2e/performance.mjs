import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { startLocal } from "./instances.mjs";

const port = 19217;
const issuer = `http://localhost:${port}`;
const session = randomUUID();
const sessionHash = createHash("sha256").update(session).digest("hex");
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function signIn(context) {
  await context.addCookies([
    {
      name: "__Host-idp_session",
      value: session,
      domain: "localhost",
      path: "/",
      secure: true,
      httpOnly: true,
    },
  ]);
}

async function verifyDirectory(browser) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.goto(issuer + "/admin/users");
    const rows = page.locator("#people tbody tr");
    assert.equal(await rows.count(), 50);
    const first = await rows.first().getAttribute("data-href");
    await page.getByRole("link", { name: "Next", exact: true }).click();
    assert.equal(await rows.count(), 50);
    assert.notEqual(await rows.first().getAttribute("data-href"), first);
    await page.getByRole("link", { name: "Previous", exact: true }).click();
    assert.equal(await rows.first().getAttribute("data-href"), first);
    const search = page.getByRole("searchbox", { name: "Filter people" });
    for (const term of ["ÅNGSTRÖM", "operator@example.test", "Team & Ops"]) {
      await search.fill(term);
      await search.press("Enter");
      await page.waitForURL((url) => url.searchParams.get("q") === term);
      assert.equal(await rows.count(), 1);
      assert.equal(await rows.first().getAttribute("data-href"), "/admin/users/operator");
    }
    await page.getByRole("link", { name: /^Disabled/ }).click();
    assert.equal(new URL(page.url()).searchParams.get("q"), "Team & Ops");
    assert.equal(await rows.count(), 0);
    assert.equal(await page.getByText("Nobody matches").isVisible(), true);
  } finally {
    await context.close();
  }
}

async function profileOidc(local) {
  const callback = "https://app.example.test/callback";
  const verifier = randomUUID() + randomUUID();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    client_id: "sample",
    redirect_uri: callback,
    response_type: "code",
    scope: "openid",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  await local.sql(`INSERT INTO oidc_clients(id,name,redirect_uris,secret_hash,secret_prefix,created_at,client_type,skip_consent)
    VALUES('sample','Sample','["${callback}"]','','',1,'public',1)`);
  const samples = { authorize: [], token: [], userinfo: [] };
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const auth = await fetch(issuer + "/authorize?" + params, {
      headers: { cookie: "__Host-idp_session=" + session },
      redirect: "manual",
    });
    await auth.arrayBuffer();
    const issued = performance.now();
    assert.equal(auth.status, 302);
    const location = new URL(auth.headers.get("location"));
    assert.equal(location.origin + location.pathname, callback);
    const code = location.searchParams.get("code");
    assert.ok(code);
    const response = await fetch(issuer + "/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "sample",
        redirect_uri: callback,
        code_verifier: verifier,
        code,
      }),
    });
    const tokens = await response.json();
    const redeemed = performance.now();
    assert.equal(response.status, 200);
    assert.ok(tokens.access_token);
    const info = await fetch(issuer + "/userinfo", {
      headers: { authorization: "Bearer " + tokens.access_token },
    });
    const user = await info.json();
    const done = performance.now();
    assert.equal(info.status, 200);
    assert.equal(user.sub, "operator");
    if (i) {
      samples.authorize.push(issued - start);
      samples.token.push(redeemed - issued);
      samples.userinfo.push(done - redeemed);
    }
  }
  console.table(
    Object.entries(samples).map(([endpoint, times]) => ({
      endpoint,
      medianMs: Number(median(times).toFixed(1)),
    })),
  );
}

async function measure(browser, path, mobileWidth) {
  const context = await browser.newContext({
    viewport: mobileWidth ? { width: mobileWidth, height: 844 } : { width: 1365, height: 900 },
    isMobile: Boolean(mobileWidth),
  });
  try {
    if (path !== "/login") await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.lastContentfulPaint = 0;
      new PerformanceObserver((list) => {
        window.lastContentfulPaint = list.getEntries().at(-1).startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
    });
    const response = await page.goto(issuer + path);
    assert.equal(response.status(), 200);
    assert.equal(new URL(page.url()).pathname, path);
    await page.waitForFunction(() => window.lastContentfulPaint > 0);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    return await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        ttfbMs: Math.round(nav.responseStart),
        lcpMs: Math.round(window.lastContentfulPaint),
        htmlBytes: nav.decodedBodySize,
        nodes: document.querySelectorAll("*").length,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
  } finally {
    await context.close();
  }
}

async function profile(browser, people, path, mobileWidth) {
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await measure(browser, path, mobileWidth));
  return {
    people,
    path,
    viewport: mobileWidth || 1365,
    ttfbMs: median(runs.map((r) => r.ttfbMs)),
    lcpMs: median(runs.map((r) => r.lcpMs)),
    htmlBytes: runs[0].htmlBytes,
    nodes: runs[0].nodes,
    overflow: runs.some((r) => r.overflow),
  };
}

const local = await startLocal({ issuer, port });
try {
  await local.sql(`INSERT INTO users(id,name,email,is_admin,created_at,updated_at)
    VALUES ('operator','Test Operator','operator@example.test',1,unixepoch(),unixepoch());
    INSERT INTO sessions(id_hash,user_id,created_at,last_seen_at,expires_at)
    VALUES ('${sessionHash}','operator',unixepoch(),unixepoch(),unixepoch()+3600);`);
  const browser = await chromium.launch();
  try {
    const results = [];
    for (const path of [
      "/login",
      "/",
      "/account",
      "/admin",
      "/admin/apps",
      "/admin/users",
      "/admin/audit",
    ]) {
      results.push(await profile(browser, 1, path));
    }
    results.push(await profile(browser, 1, "/login", 390));
    for (const width of [320, 390]) results.push(await profile(browser, 1, "/admin/audit", width));
    await local.sql(`WITH RECURSIVE person(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM person WHERE i<500)
      INSERT INTO users(id,name,email,created_at,updated_at,last_sign_in_at)
      SELECT 'person-'||i,'Person '||i,i||'@example.test',1,1,unixepoch()-1209600 FROM person;`);
    for (const width of [undefined, 390])
      results.push(await profile(browser, 500, "/admin/users", width));
    console.table(results);
    for (const r of results)
      assert.equal(r.overflow, false, `Horizontal overflow on ${r.path} at ${r.viewport}px`);
    await local.sql(`UPDATE users SET name='Ångström' WHERE id='operator';
      INSERT INTO groups(id,name,created_at) VALUES('ops','Team & Ops',1);
      INSERT INTO group_members(group_id,user_id,created_at) VALUES('ops','operator',1);`);
    await verifyDirectory(browser);
    console.log("Directory paging and cross-page name, email and group searches passed");
    await profileOidc(local);
  } finally {
    await browser.close();
  }
} finally {
  await local.stop();
}
