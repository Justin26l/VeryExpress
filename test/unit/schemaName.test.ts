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

import { collectDeclaredSchemas, schemaNameTemplate } from "../../src/generators/db/schemaName.generator";
import typeormEntityTemplate from "../../src/generators/db/typeormEntity.template";
import { checkDeclaredSchema } from "../../src/preprocess/jsonschemaFormat";
import * as types from "../../src/types/types";

/**
 * `x-documentConfig.schema` is validated at generation time and then interpolated into DDL, so the
 * accepted shape is one plain PostgreSQL identifier. `log.error` calls `process.exit(1)` — mocked
 * here so the rejection paths can be asserted instead of killing the run.
 */

function doc(documentName: string, schema?: string): types.jsonSchema {
    const config: types.documentConfig = { documentName, restApi: { methods: [] } };
    if (schema !== undefined) config.schema = schema;
    return { type: "object", "x-documentConfig": config, properties: {} };
}

describe("collectDeclaredSchemas", () => {
    it("collects every declared schema once, in lexical order", () => {
        const schemas = [
            doc("Task", "kernel"),
            doc("MenuItem", "app"),
            doc("Invoice", "accounting"),
            doc("Note", "kernel"),
            doc("Plain"),
        ];

        expect(collectDeclaredSchemas(schemas)).toEqual(["accounting", "app", "kernel"]);
    });

    it("returns an empty list when no document declares a schema", () => {
        expect(collectDeclaredSchemas([doc("Task"), doc("Plain")])).toEqual([]);
    });
});

describe("schemaNameTemplate", () => {
    it("emits the union type and the runtime list from the same values", () => {
        const source = schemaNameTemplate(["accounting", "app", "kernel"]);

        expect(source).toContain('export type SchemaName = "accounting" | "app" | "kernel";');
        expect(source).toContain(`export enum vexDbSchemas {
    "accounting" = "accounting",
    "app" = "app",
    "kernel" = "kernel",
}`);
    });

    it("keeps every member aligned on one indent level", () => {
        const source = schemaNameTemplate(["app", "kernel"]);
        const members = source.split("\n").filter(line => line.startsWith("    ") && line.includes(" = "));

        expect(members).toEqual([
            '    "app" = "app",',
            '    "kernel" = "kernel",',
        ]);
    });
});

describe("checkDeclaredSchema", () => {
    beforeEach(() => {
        logError.mockReset();
        logWarn.mockReset();
    });

    it("accepts a plain identifier on the sql target", () => {
        checkDeclaredSchema(doc("Task", "kernel"), "./schemas/Task.json", "sql");

        expect(logError).not.toHaveBeenCalled();
        expect(logWarn).not.toHaveBeenCalled();
    });

    it("is silent when the key is absent", () => {
        checkDeclaredSchema(doc("Task"), "./schemas/Task.json", "sql");

        expect(logError).not.toHaveBeenCalled();
        expect(logWarn).not.toHaveBeenCalled();
    });

    it.each(["1kernel", "kernel-name", "kernel schema", "", "Kernel;DROP"])(
        "rejects %j",
        (name) => {
            checkDeclaredSchema(doc("Task", name), "./schemas/Task.json", "sql");

            expect(logError).toHaveBeenCalledTimes(1);
            expect(logWarn).not.toHaveBeenCalled();
        },
    );

    it("warns when the target is not sql", () => {
        checkDeclaredSchema(doc("Task", "kernel"), "./schemas/Task.json", "mongo");

        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logError).not.toHaveBeenCalled();
    });
});

describe("typeormEntityTemplate table decorator", () => {
    function entitySource(schema?: string): string {
        const options = { documentName: "Task", tableName: "task", columns: [] as never[] };
        return schema === undefined
            ? typeormEntityTemplate(options)
            : typeormEntityTemplate({ ...options, schema });
    }

    it("keeps the bare table name when no schema is declared", () => {
        expect(entitySource()).toContain('@Entity("task")');
    });

    it("does not import the schema enum when no schema is declared", () => {
        expect(entitySource()).not.toContain("SchemaName.gen");
    });

    it("carries schema and table name when one is declared", () => {
        expect(entitySource("kernel")).toContain('@Entity({ schema: vexDbSchemas.kernel, name: "task" })');
    });

    it("imports the schema enum into the import block, not after the re-export", () => {
        const source = entitySource("kernel");
        const importLine = source.indexOf('import { vexDbSchemas } from "./../_types/SchemaName.gen";');
        const reExport = source.indexOf('export * from "./../_types/Task.gen";');

        expect(importLine).toBeGreaterThan(-1);
        expect(importLine).toBeLessThan(reExport);
    });
});
