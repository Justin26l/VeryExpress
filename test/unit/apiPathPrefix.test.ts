import { beforeEach, describe, expect, it, vi } from "vitest";

const { logError, logWarn } = vi.hoisted(() => ({ logError: vi.fn(), logWarn: vi.fn() }));

vi.mock("../../src/utils/logger", () => ({
    default: {
        process: vi.fn(),
        writing: vi.fn(),
        info: vi.fn(),
        warn: logWarn,
        error: logError,
    },
}));

import { resolveApiRoutes } from "../../src/preprocess/apiPathPrefix";
import * as types from "../../src/types/types";

/**
 * `app.apiPathPrefix` decides whether a document controller route carries a project segment.
 * `log.error` calls `process.exit(1)` — mocked here so the rejection paths can be asserted
 * instead of killing the run.
 */

function doc(
    documentName: string,
    overrides: { schema?: string; pathPrefix?: string; methods?: types.schemaMethod[] } = {},
): { path: string; schema: types.jsonSchema } {
    const config: types.documentConfig = {
        documentName,
        restApi: {
            methods: overrides.methods ?? ["get"],
            pathPrefix: overrides.pathPrefix,
        },
    };
    if (overrides.schema !== undefined) config.schema = overrides.schema;
    return {
        path: `/schemas/${documentName}.json`,
        schema: { type: "object", "x-documentConfig": config, properties: {} },
    };
}

function options(apiPathPrefix?: string, dbType: "sql" | "mongo" = "sql"): types.compilerOptions {
    return { app: { apiPathPrefix }, dbType } as unknown as types.compilerOptions;
}

function routes(entries: [string, string][]): Map<string, string> {
    return new Map(entries);
}

beforeEach(() => {
    logError.mockReset();
    logWarn.mockReset();
});

describe("resolveApiRoutes", () => {
    it("keeps the bare document name when the mode is absent", () => {
        expect(resolveApiRoutes([doc("MenuItem")], options())).toEqual(routes([["MenuItem", "menuitem"]]));
        expect(logError).not.toHaveBeenCalled();
    });

    it("keeps the bare document name when the mode is none", () => {
        expect(resolveApiRoutes([doc("MenuItem")], options("none"))).toEqual(routes([["MenuItem", "menuitem"]]));
    });

    it("prefixes the document that declares restApi.pathPrefix", () => {
        const result = resolveApiRoutes(
            [doc("MenuItem", { pathPrefix: "app" }), doc("Task")],
            options("custom"),
        );

        expect(result).toEqual(routes([["MenuItem", "app/menuitem"], ["Task", "task"]]));
    });

    it("accepts a two-segment pathPrefix", () => {
        const result = resolveApiRoutes([doc("MenuItem", { pathPrefix: "v1/app" })], options("custom"));

        expect(result).toEqual(routes([["MenuItem", "v1/app/menuitem"]]));
    });

    it("prefixes from x-documentConfig.schema in schema mode", () => {
        const result = resolveApiRoutes(
            [
                doc("MenuItem", { schema: "app" }),
                doc("Task"),
                doc("Invoice", { schema: "public" }),
            ],
            options("schema"),
        );

        expect(result).toEqual(routes([
            ["MenuItem", "app/menuitem"],
            ["Task", "task"],
            ["Invoice", "invoice"],
        ]));
    });

    it("skips a document that generates no controller", () => {
        const result = resolveApiRoutes([doc("Report", { methods: [] })], options("schema"));

        expect(result.size).toBe(0);
    });

    it("rejects an unknown mode, naming the accepted values", () => {
        resolveApiRoutes([doc("MenuItem")], options("prefix"));

        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toContain("app.apiPathPrefix");
        expect(logError.mock.calls[0][0]).toContain("none");
        expect(logError.mock.calls[0][0]).toContain("custom");
        expect(logError.mock.calls[0][0]).toContain("schema");
    });

    it("rejects an uppercase pathPrefix, naming the document and the value", () => {
        resolveApiRoutes([doc("MenuItem", { pathPrefix: "App" })], options("custom"));

        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toContain("MenuItem");
        expect(logError.mock.calls[0][0]).toContain("App");
    });

    it("rejects a pathPrefix with more than two segments", () => {
        resolveApiRoutes([doc("MenuItem", { pathPrefix: "v1/app/menu" })], options("custom"));

        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toContain("v1/app/menu");
    });

    it("rejects a pathPrefix with a trailing slash", () => {
        resolveApiRoutes([doc("MenuItem", { pathPrefix: "app/" })], options("custom"));

        expect(logError).toHaveBeenCalledTimes(1);
    });

    it("rejects api as a pathPrefix segment", () => {
        resolveApiRoutes([doc("MenuItem", { pathPrefix: "api/app" })], options("custom"));

        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toContain("api");
    });

    it("rejects a schema that is legal for PostgreSQL but not for a route", () => {
        resolveApiRoutes([doc("MenuItem", { schema: "App" })], options("schema"));

        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toContain("MenuItem");
        expect(logError.mock.calls[0][0]).toContain("App");
    });

    it("names both documents that resolve to the same route", () => {
        resolveApiRoutes([doc("Tax"), doc("TAX")], options());

        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError.mock.calls[0][0]).toContain("Tax");
        expect(logError.mock.calls[0][0]).toContain("TAX");
        expect(logError.mock.calls[0][0]).toContain("tax");
    });

    it("warns once and keeps flat routes when mongo has no schema to prefix", () => {
        const result = resolveApiRoutes([doc("MenuItem", { schema: "app" })], options("schema", "mongo"));

        expect(result).toEqual(routes([["MenuItem", "menuitem"]]));
        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logWarn.mock.calls[0][0]).toContain("schema");
        expect(logWarn.mock.calls[0][0]).toContain("mongo");
    });

    it("warns once when a document declares pathPrefix while the mode ignores it", () => {
        resolveApiRoutes(
            [doc("MenuItem", { pathPrefix: "app" }), doc("Task", { pathPrefix: "ops" })],
            options("schema"),
        );

        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logWarn.mock.calls[0][0]).toContain("MenuItem");
        expect(logWarn.mock.calls[0][0]).toContain("Task");
    });
});
