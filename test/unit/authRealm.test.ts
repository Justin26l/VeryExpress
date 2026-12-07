import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { authRealm } from "../../src/utils/generator";
import { authRealmTemplate } from "../../src/generators/projectSettings/authRealm.generator";
import authControllerTemplate from "../../src/generators/routes/authController.template";
import * as types from "../../src/types/types";

function options(realm?: unknown): types.compilerOptions {
    return {
        auth: {
            localAuth: true,
            oauthProviders: {},
            realm,
        },
    } as unknown as types.compilerOptions;
}

const repoRoot = path.join(__dirname, "..", "..");
const readSource = (relativePath: string): string =>
    fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

/**
 * Runs the generated `tokenRealmMatches` body in a sandbox: the file is TypeScript, but its logic is
 * two plain expressions, so stripping the type annotations is enough to execute it.
 */
function matches(realm: string | undefined, claim: unknown): boolean {
    const source = authRealmTemplate(realm)
        .replace("export const authRealm: string | undefined =", "const authRealm =")
        .replace("export function tokenRealmMatches(claim: unknown): boolean", "function tokenRealmMatches(claim)");
    const exported = vm.runInNewContext(`${source}\n({ tokenRealmMatches });`) as {
        tokenRealmMatches(claim: unknown): boolean;
    };

    return exported.tokenRealmMatches(claim);
}

/**
 * `auth.realm` is a token boundary, so an unusable value must stop generation rather than degrade to
 * "no boundary". The generated constant is the only place the value reaches the app: the middleware
 * and the service are static copies that import it.
 */
describe("authRealm", () => {
    it("is undefined when the config leaves it out", () => {
        expect(authRealm(options())).toBeUndefined();
    });

    it("returns a value that fits a claim", () => {
        expect(authRealm(options("admin"))).toBe("admin");
        expect(authRealm(options("app.v2-prod_1"))).toBe("app.v2-prod_1");
        expect(authRealm(options("a".repeat(64)))).toBe("a".repeat(64));
    });

    it("rejects an empty or non-string value", () => {
        expect(() => authRealm(options(""))).toThrow(/must be a non-empty string/);
        expect(() => authRealm(options(true))).toThrow(/must be a non-empty string/);
        expect(() => authRealm(options(7))).toThrow(/must be a non-empty string/);
    });

    it("rejects characters outside A-Za-z0-9._-", () => {
        expect(() => authRealm(options("admin app"))).toThrow(/A-Za-z0-9\._-/);
        expect(() => authRealm(options("admin/app"))).toThrow(/A-Za-z0-9\._-/);
        expect(() => authRealm(options("管理员"))).toThrow(/A-Za-z0-9\._-/);
    });

    it("rejects a value longer than 64 characters", () => {
        expect(() => authRealm(options("a".repeat(65)))).toThrow(/at most 64 characters/);
    });
});

describe("authRealmTemplate", () => {
    it("writes undefined for a build with no realm", () => {
        expect(authRealmTemplate(undefined)).toContain("export const authRealm: string | undefined = undefined;");
    });

    it("writes the realm as a literal", () => {
        expect(authRealmTemplate("admin")).toContain('export const authRealm: string | undefined = "admin";');
    });

    it("accepts every token when no realm is configured", () => {
        expect(authRealmTemplate(undefined)).toContain("return authRealm === undefined || claim === authRealm;");
    });

    it("rejects a missing claim or another realm once a realm is configured", () => {
        expect(matches("admin", "admin")).toBe(true);
        expect(matches("admin", "app")).toBe(false);
        expect(matches("admin", undefined)).toBe(false);
    });

    it("accepts any claim when no realm is configured", () => {
        expect(matches(undefined, "admin")).toBe(true);
        expect(matches(undefined, undefined)).toBe(true);
    });
});

describe("realm claim on minted tokens", () => {
    it("stamps the claim on every token JWTService mints, access and refresh alike", () => {
        const source = readSource("src/templates/_services/auth/JWTService.ts");

        expect(source).toContain('import { authRealm } from "../../_types/AuthRealm.gen";');
        // generateToken is the single minting path used by returnToken, generateAccessToken and generateRefreshToken
        expect(source).toContain("if (authRealm !== undefined) data.realm = authRealm;");
        expect(source).toContain("private generateToken(");
        expect(source).toContain("const accessToken = this.generateToken(this.tokenPayload(userProfile)");
        expect(source).toContain("const refreshToken = this.generateToken({ vexUserId: this.userIdOf(userProfile) }");
    });
});

describe("realm check on verified tokens", () => {
    it("checks the claim in the sign-in Authentication middleware", () => {
        const source = readSource("src/templates/_middlewares/Authentication.ts");

        expect(source).toContain('import { tokenRealmMatches } from "../_types/AuthRealm.gen";');
        expect(source).toContain("if (!tokenRealmMatches(tokenData.realm)) {");
        expect(source).toContain('new VexResErr(401, undefined, "Token realm does not match this app")');
    });

    it("checks the claim in the verify-only Authentication middleware", () => {
        const source = readSource("src/generators/middlewares/authentication.generator.ts");

        expect(source).toContain('import { tokenRealmMatches } from "../_types/AuthRealm.gen";');
        expect(source).toContain("if (!tokenRealmMatches(tokenData.realm)) {");
        expect(source).toContain('new VexResErr(401, undefined, "Token realm does not match this app")');
    });

    it("checks the claim in the refresh route, which verifies outside the middleware", () => {
        const source = authControllerTemplate(options("admin"));

        expect(source).toContain('import { tokenRealmMatches } from "../_types/AuthRealm.gen";');
        expect(source).toContain("if (!tokenRealmMatches(payload.realm)) throw new VexResErr(401, null,");
    });
});
