import fs from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
    APP_DIR,
    E2E_ROOT,
    buildApp,
    ensurePostgres,
    generateAppAt,
    installAppIfNeeded,
    startApp,
    stopPostgres,
    type RunningApp,
} from "../helpers/e2e";
import { repoRoot } from "../helpers/paths";

/**
 * Tenant isolation — `option` mode, end to end.
 *
 * Login is tenant-agnostic. The client lists the user's tenants, selects one, and receives a
 * token whose `tenantId` claim scopes every later request. Two users in two tenants must not
 * see each other's rows; a guest falls back to the header.
 *
 * The scenario also carries the account-deletion and quit-tenant contract: deletion is
 * account-level and cleans every tenant, quitting removes one mapping and nothing else.
 */
const describeE2E = process.env.VEX_E2E === "1" ? describe : describe.skip;

const ROOT = path.join(E2E_ROOT, "tenant-option");
const APP_DIR_OPTION = path.join(ROOT, "app");
const PORT = 3201;
/** Project carries the tenant rule, Note has none, Task is tenant-scoped and soft-deleted. */
const SCHEMA_FIXTURES = path.join(repoRoot, "test", "fixtures", "e2e", "tenant-delete", "schemas");

const CONFIG = {
    jsonSchemaDir: "./schemas",
    rootDir: "./app",
    dbType: "sql",
    app: {
        enableSwagger: true,
        useUserSchema: true,
        useObjectID: true,
        allowApiCreateUpdate_id: false,
    },
    auth: {
        localAuth: true,
        useHttpOnlyCookieToken: true,
        deleteAccount: {
            enabled: true,
            deleteTables: ["Project", "Note", "Task"],
        },
        oauthProviders: { google: false, github: false },
    },
    useRBAC: { roles: ["visitor", "member", "admin"], default: "admin" },
    tenant: { enable: true, IsolationMode: "option" },
    generator: { commitBeforeGenerate: false },
};

describeE2E("generated app — tenant option mode", () => {
    let app: RunningApp;
    let dbStartedByUs = false;

    const run = Date.now();
    const suffix = String(run).padStart(12, "0").slice(-12);
    const tenantA = `11111111-1111-4111-8111-${suffix}`;
    const tenantB = `22222222-2222-4222-8222-${suffix}`;

    const password = "Secret123!";
    const emailA = `option-a+${run}@test.local`;
    const emailB = `option-b+${run}@test.local`;
    /** Separate account: creating a tenant here must not disturb the deletion case below. */
    const emailCreate = `option-create+${run}@test.local`;
    const emailLeave = `option-leave+${run}@test.local`;
    const emailDelete = `option-delete+${run}@test.local`;

    let tokenA: string;
    let indexA: string;
    let tokenB: string;
    let indexB: string;
    let preSelectTokenA: string;
    let preSelectIndexA: string;
    let projectA: string;

    const auth = (token: string, index: string) => ({
        Authorization: `Bearer ${token}`,
        "X-Auth-Index": index,
        "Content-Type": "application/json",
    });

    async function register(email: string, tenantId?: string): Promise<void> {
        const res = await fetch(`${app.baseUrl}/api/auth/register`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...(tenantId ? { "x-tenant-id": tenantId } : {}),
            },
            body: JSON.stringify({ email, password }),
        });
        expect(res.status, `register ${email}`).toBe(201);
    }

    async function login(email: string): Promise<{ accessToken: string; accessTokenIndex: string }> {
        const loginRes = await fetch(`${app.baseUrl}/api/auth/local`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
        });
        expect(loginRes.status, `login ${email}`).toBe(302);

        const code = new URL(`http://localhost${(await loginRes.json()).result.url}`).searchParams.get("code");
        const tokenRes = await fetch(`${app.baseUrl}/api/auth/token?code=${code}`, { method: "POST" });
        expect(tokenRes.status, `exchange ${email}`).toBe(200);

        return (await tokenRes.json()).result;
    }

    async function selectTenant(
        token: string,
        index: string,
        tenantId: string,
    ): Promise<{ accessToken: string; accessTokenIndex: string; refreshToken: string; refreshTokenIndex: string }> {
        const res = await fetch(`${app.baseUrl}/api/tenant/select`, {
            method: "POST",
            headers: auth(token, index),
            body: JSON.stringify({ tenantId }),
        });
        expect(res.status, `select ${tenantId}`).toBe(200);
        return (await res.json()).result;
    }

    const claimsOf = (token: string) =>
        JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));

    /** One row in each cleanup table, linked to `userId` — the deletion cases assert on these. */
    async function createCleanupRows(token: string, index: string, userId: string): Promise<void> {
        const bodies = [
            ["/api/project", { title: "cleanup project", userId }],
            ["/api/note", { text: "cleanup note", userId }],
            ["/api/task", { title: "cleanup task", userId }],
        ] as const;

        for (const [path, body] of bodies) {
            const res = await fetch(`${app.baseUrl}${path}`, {
                method: "POST",
                headers: auth(token, index),
                body: JSON.stringify(body),
            });
            expect(res.status, `create ${path}`).toBe(201);
        }
    }

    beforeAll(async () => {
        generateAppAt(CONFIG, ROOT, SCHEMA_FIXTURES);
        installAppIfNeeded();
        const modulesLink = path.join(APP_DIR_OPTION, "node_modules");
        if (!fs.existsSync(modulesLink)) {
            fs.symlinkSync(path.join(APP_DIR, "node_modules"), modulesLink, "dir");
        }
        buildApp(APP_DIR_OPTION);

        const db = await ensurePostgres();
        dbStartedByUs = db.startedByUs;
        app = await startApp(db.url, { appDir: APP_DIR_OPTION, port: PORT });

        await register(emailA, tenantA);
        await register(emailB, tenantB);
        await register(emailCreate);
        await register(emailLeave, tenantB);
        await register(emailDelete, tenantA);
    }, 900_000);

    afterAll(async () => {
        await app?.stop();
        if (dbStartedByUs) stopPostgres();
    });

    it("logs in without a tenant, then selects one", async () => {
        const a = await login(emailA);
        expect(claimsOf(a.accessToken).tenantId).toBeUndefined();

        const listed = await fetch(`${app.baseUrl}/api/tenant`, { headers: auth(a.accessToken, a.accessTokenIndex) });
        expect(listed.status).toBe(200);
        expect((await listed.json()).result.tenants).toEqual([{ tenantId: tenantA }]);

        const selected = await selectTenant(a.accessToken, a.accessTokenIndex, tenantA);
        expect(claimsOf(selected.accessToken).tenantId).toBe(tenantA);

        preSelectTokenA = a.accessToken;
        preSelectIndexA = a.accessTokenIndex;
        tokenA = selected.accessToken;
        indexA = selected.accessTokenIndex;

        const b = await login(emailB);
        const selectedB = await selectTenant(b.accessToken, b.accessTokenIndex, tenantB);
        tokenB = selectedB.accessToken;
        indexB = selectedB.accessTokenIndex;
    });

    it("creates a tenant and switches to it", async () => {
        const pre = await login(emailCreate);
        expect(claimsOf(pre.accessToken).tenantId).toBeUndefined();

        const created = await fetch(`${app.baseUrl}/api/tenant/create`, {
            method: "POST",
            headers: auth(pre.accessToken, pre.accessTokenIndex),
        });
        expect(created.status).toBe(201);

        const result = (await created.json()).result;
        const newTenant = claimsOf(result.accessToken).tenantId;
        expect(newTenant).toEqual(expect.any(String));
        expect(newTenant).not.toBe(tenantA);

        const scoped = await fetch(`${app.baseUrl}/api/project/search`, {
            method: "POST",
            headers: auth(result.accessToken, result.accessTokenIndex),
            body: JSON.stringify({ filter: {}, pagination: { page: 1, perPage: 20 } }),
        });
        expect(scoped.status).toBe(200);
        expect((await scoped.json()).result.total).toBe(0);

        const listed = await fetch(`${app.baseUrl}/api/tenant`, {
            headers: auth(result.accessToken, result.accessTokenIndex),
        });
        const tenants = (await listed.json()).result.tenants.map((row: { tenantId: string }) => row.tenantId);
        expect(tenants).toEqual([newTenant]);
    });

    it("serves the create page", async () => {
        const page = await fetch(`${app.baseUrl}/tenant`);
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("Create tenant");
    });

    it("refuses a tenant the user does not belong to", async () => {
        const pre = await login(emailA);
        const res = await fetch(`${app.baseUrl}/api/tenant/select`, {
            method: "POST",
            headers: auth(pre.accessToken, pre.accessTokenIndex),
            body: JSON.stringify({ tenantId: tenantB }),
        });
        expect(res.status).toBe(403);
    });

    it("rejects a protected request from a token without a tenant", async () => {
        const res = await fetch(`${app.baseUrl}/api/project/search`, {
            method: "POST",
            headers: auth(preSelectTokenA, preSelectIndexA),
            body: JSON.stringify({ filter: {}, pagination: { page: 1, perPage: 20 } }),
        });
        expect(res.status).toBe(401);
    });

    it("stamps the token's tenant on create", async () => {
        const res = await fetch(`${app.baseUrl}/api/project`, {
            method: "POST",
            headers: auth(tokenA, indexA),
            body: JSON.stringify({ title: "Option mode project" }),
        });
        expect(res.status).toBe(201);

        const { result } = await res.json();
        projectA = result._id;
        expect(result.tenantId).toBe(tenantA);
    });

    it("keeps tenants apart", async () => {
        const own = await fetch(`${app.baseUrl}/api/project/search`, {
            method: "POST",
            headers: auth(tokenA, indexA),
            body: JSON.stringify({ filter: {}, pagination: { page: 1, perPage: 20 } }),
        });
        expect(own.status).toBe(200);
        expect((await own.json()).result.total).toBe(1);

        const other = await fetch(`${app.baseUrl}/api/project/search`, {
            method: "POST",
            headers: auth(tokenB, indexB),
            body: JSON.stringify({ filter: {}, pagination: { page: 1, perPage: 20 } }),
        });
        expect((await other.json()).result.total).toBe(0);

        const get = await fetch(`${app.baseUrl}/api/project/${projectA}`, {
            headers: auth(tokenB, indexB),
        });
        expect(get.status).toBe(404);

        const del = await fetch(`${app.baseUrl}/api/project/${projectA}`, {
            method: "DELETE",
            headers: auth(tokenB, indexB),
        });
        expect(del.status).toBe(404);
    });

    it("uses the token claim over the header", async () => {
        const res = await fetch(`${app.baseUrl}/api/project/search`, {
            method: "POST",
            headers: { ...auth(tokenA, indexA), "x-tenant-id": tenantB },
            body: JSON.stringify({ filter: {}, pagination: { page: 1, perPage: 20 } }),
        });
        expect(res.status).toBe(200);
        expect((await res.json()).result.total).toBe(1);
    });

    it("requires credentials for guest CRUD routes", async () => {
        // generated CRUD controllers carry @Security, so the header fallback is not reachable
        // there; it applies to unsecured routes (auth UI, custom public controllers)
        const res = await fetch(`${app.baseUrl}/api/project/search`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-tenant-id": tenantA },
            body: JSON.stringify({ filter: {}, pagination: { page: 1, perPage: 20 } }),
        });
        expect(res.status).toBe(401);
    });

    it("refuses a forged tenant in the request body", async () => {
        const res = await fetch(`${app.baseUrl}/api/project/${projectA}`, {
            method: "PATCH",
            headers: auth(tokenA, indexA),
            body: JSON.stringify({ title: "moved", tenantId: tenantB }),
        });
        expect(res.status).toBe(400);
    });

    it("quits one tenant and keeps the account usable", async () => {
        const session = await login(emailLeave);
        const selected = await selectTenant(session.accessToken, session.accessTokenIndex, tenantB);

        const quit = await fetch(`${app.baseUrl}/api/auth/quit-tenant`, {
            method: "POST",
            headers: auth(selected.accessToken, selected.accessTokenIndex),
        });
        expect(quit.status).toBe(200);
        expect((await quit.json()).result).toEqual({ tenantId: tenantB, removed: 1 });

        const refreshed = await fetch(`${app.baseUrl}/api/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                refreshToken: selected.refreshToken,
                refreshTokenIndex: selected.refreshTokenIndex,
            }),
        });
        expect(refreshed.status, "refresh re-validates the mapping").toBe(401);

        const again = await login(emailLeave);
        expect(claimsOf(again.accessToken).tenantId, "the account survives").toBeUndefined();

        const listed = await fetch(`${app.baseUrl}/api/tenant`, {
            headers: auth(again.accessToken, again.accessTokenIndex),
        });
        expect((await listed.json()).result.tenants).toEqual([]);
    });

    it("answers 404 when the tenant was already left", async () => {
        const session = await login(emailLeave);

        const quit = await fetch(`${app.baseUrl}/api/auth/quit-tenant`, {
            method: "POST",
            headers: { ...auth(session.accessToken, session.accessTokenIndex), "x-tenant-id": tenantB },
        });
        expect(quit.status).toBe(404);
    });

    it("tombstones the account and cleans every tenant it belonged to", async () => {
        const session = await login(emailDelete);
        const selected = await selectTenant(session.accessToken, session.accessTokenIndex, tenantA);

        const deleteUserId = claimsOf(selected.accessToken).vexUserId;
        await createCleanupRows(selected.accessToken, selected.accessTokenIndex, deleteUserId);

        const created = await fetch(`${app.baseUrl}/api/tenant/create`, {
            method: "POST",
            headers: auth(selected.accessToken, selected.accessTokenIndex),
        });
        expect(created.status).toBe(201);
        const secondTenant = (await created.json()).result;
        await createCleanupRows(secondTenant.accessToken, secondTenant.accessTokenIndex, deleteUserId);

        // the calling token carries no tenant claim: deletion must not need one
        const res = await fetch(`${app.baseUrl}/api/auth/delete-account`, {
            method: "POST",
            headers: auth(session.accessToken, session.accessTokenIndex),
        });
        expect(res.status).toBe(200);

        const { result } = await res.json();
        expect(result.tenantId, "no single tenant is reported").toBeUndefined();
        expect(result.tombstonedAt.length, "the marker was written").toBeGreaterThan(0);
        expect(result.deleted.userTenants, "both mappings removed").toBe(2);
        // Note has no tenant rule, so one pass reaches both of its rows
        expect(result.related).toEqual({ Project: 2, Note: 2, Task: 2 });

        const stale = await fetch(`${app.baseUrl}/api/tenant`, {
            headers: auth(session.accessToken, session.accessTokenIndex),
        });
        expect(stale.status, "the tombstone rejects the old token").toBe(401);

        const relogin = await fetch(`${app.baseUrl}/api/auth/local`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: emailDelete, password }),
        });
        expect(relogin.status, "the account cannot sign in again").toBe(400);
    });
});
