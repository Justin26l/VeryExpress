import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import { resolveEnumNameMap, resolveRelationsMap, shortHash } from "~/utils/naming";
import * as interfaceGen from "~/generators/interface/generator";
import * as typeormEntityGen from "~/generators/db/typeormEntity.generator";
import * as types from "~/types/types";

function makeSchema(
    documentName: string,
    properties: Record<string, types.jsonSchemaPropsItem>,
): types.jsonSchema {
    return {
        type: "object",
        "x-documentConfig": {
            documentName,
            restApi: { methods: ["get"] },
        } as types.documentConfig,
        properties,
    };
}

describe("resolveEnumNameMap", () => {
    it("prefixes enum names with documentName to avoid cross-table collisions", () => {
        const journal = makeSchema("JournalEntry", {
            status: { type: "string", enum: ["draft", "posted"] },
        });
        const period = makeSchema("Period", {
            status: { type: "string", enum: ["open", "closed"] },
        });

        const map = resolveEnumNameMap([journal, period]);
        expect(map.get("JournalEntry.status")).toBe("JournalEntryStatusEnum");
        expect(map.get("Period.status")).toBe("PeriodStatusEnum");
    });

    it("uses x-enumName when provided", () => {
        const order = makeSchema("Order", {
            status: { type: "string", enum: ["paid", "void"], "x-enumName": "OrderState" },
        });

        const map = resolveEnumNameMap([order]);
        expect(map.get("Order.status")).toBe("OrderState");
    });

    it("appends deterministic short hash when custom x-enumName collides", () => {
        const a = makeSchema("Order", {
            status: { type: "string", enum: ["a"], "x-enumName": "SharedStatus" },
        });
        const b = makeSchema("Invoice", {
            status: { type: "string", enum: ["b"], "x-enumName": "SharedStatus" },
        });

        const mapAB = resolveEnumNameMap([a, b]);
        const mapBA = resolveEnumNameMap([b, a]);

        expect(mapAB.get("Order.status")).toBe(`SharedStatus_${shortHash("Order.status")}`);
        expect(mapAB.get("Invoice.status")).toBe(`SharedStatus_${shortHash("Invoice.status")}`);
        expect(mapAB.get("Order.status")).toBe(mapBA.get("Order.status"));
        expect(mapAB.get("Invoice.status")).toBe(mapBA.get("Invoice.status"));
    });

    it("resolves array items.enum with default name and x-enumName on items", () => {
        const contact = makeSchema("Contact", {
            roles: {
                type: "array",
                items: {
                    type: "string",
                    enum: ["customer", "supplier", "employee"],
                },
            },
            tags: {
                type: "array",
                items: {
                    type: "string",
                    enum: ["vip", "lead"],
                    "x-enumName": "ContactTag",
                },
            },
        });

        const map = resolveEnumNameMap([contact]);
        expect(map.get("Contact.roles")).toBe("ContactRolesEnum");
        expect(map.get("Contact.tags")).toBe("ContactTag");
    });
});

describe("resolveRelationsMap", () => {
    it("keeps camelCase(targetDoc) and camelCase(sourceDoc) for single non-self FK", () => {
        const user = makeSchema("User", { _id: { type: "string" } });
        const userRole = makeSchema("UserRole", {
            _id: { type: "string" },
            userId: {
                type: "string",
                "x-foreignKey": {
                    schemaName: "User",
                    fieldName: "_id",
                    relationType: types.DbRelationType.ManyToOne,
                },
            },
        });

        const map = resolveRelationsMap([user, userRole]);
        expect(map.get("UserRole")?.local).toEqual([
            {
                side: "local",
                sourceDoc: "UserRole",
                targetDoc: "User",
                joinColumnName: "userId",
                propertyName: "user",
                inversePropertyName: "userRole",
                relationType: types.DbRelationType.ManyToOne,
            },
        ]);
        expect(map.get("User")?.inverse).toEqual([
            {
                side: "inverse",
                sourceDoc: "UserRole",
                targetDoc: "User",
                joinColumnName: "userId",
                propertyName: "userRole",
                inversePropertyName: "user",
                relationType: types.DbRelationType.OneToMany,
            },
        ]);
    });

    it("falls back to joinColumnName_targetDoc for multiple FKs to same parent regardless of Id suffix", () => {
        const account = makeSchema("Account", { _id: { type: "string" } });
        const transfer = makeSchema("Transfer", {
            _id: { type: "string" },
            debitAccount: {
                type: "string",
                "x-foreignKey": {
                    schemaName: "Account",
                    fieldName: "_id",
                    relationType: types.DbRelationType.ManyToOne,
                },
            },
            creditAccountId: {
                type: "string",
                "x-foreignKey": {
                    schemaName: "Account",
                    fieldName: "_id",
                    relationType: types.DbRelationType.ManyToOne,
                },
            },
        });

        const map = resolveRelationsMap([account, transfer]);
        expect(map.get("Transfer")?.local.map((r) => [r.joinColumnName, r.propertyName, r.inversePropertyName])).toEqual([
            ["debitAccount", "debitAccount_account", "transfer_debitAccount"],
            ["creditAccountId", "creditAccountId_account", "transfer_creditAccountId"],
        ]);
        expect(map.get("Account")?.inverse.map((r) => [r.propertyName, r.inversePropertyName])).toEqual([
            ["transfer_debitAccount", "debitAccount_account"],
            ["transfer_creditAccountId", "creditAccountId_account"],
        ]);
    });

    it("emits both owning and inverse sides for self-FK with aligned inversePropertyName", () => {
        const entry = makeSchema("JournalEntry", {
            _id: { type: "string" },
            reversalOf: {
                type: "string",
                "x-foreignKey": {
                    schemaName: "JournalEntry",
                    fieldName: "_id",
                    relationType: types.DbRelationType.OneToOne,
                },
            },
        });

        const map = resolveRelationsMap([entry]);
        expect(map.get("JournalEntry")?.local).toEqual([
            {
                side: "local",
                sourceDoc: "JournalEntry",
                targetDoc: "JournalEntry",
                joinColumnName: "reversalOf",
                propertyName: "reversalOf_journalEntry",
                inversePropertyName: "journalEntry_reversalOf",
                relationType: types.DbRelationType.OneToOne,
            },
        ]);
        expect(map.get("JournalEntry")?.inverse).toEqual([
            {
                side: "inverse",
                sourceDoc: "JournalEntry",
                targetDoc: "JournalEntry",
                joinColumnName: "reversalOf",
                propertyName: "journalEntry_reversalOf",
                inversePropertyName: "reversalOf_journalEntry",
                relationType: types.DbRelationType.OneToOne,
            },
        ]);
    });

    it("hashes remaining collisions on a document and keeps inversePropertyName in sync", () => {
        const alpha = makeSchema("Alpha", {
            betaId: {
                type: "string",
                "x-foreignKey": {
                    schemaName: "Beta",
                    fieldName: "_id",
                    relationType: types.DbRelationType.ManyToOne,
                },
            },
        });
        const beta = makeSchema("Beta", {
            alphaId: {
                type: "string",
                "x-foreignKey": {
                    schemaName: "Alpha",
                    fieldName: "_id",
                    relationType: types.DbRelationType.ManyToOne,
                },
            },
        });

        const map = resolveRelationsMap([alpha, beta]);
        const alphaLocal = map.get("Alpha")!.local[0];
        const alphaInverse = map.get("Alpha")!.inverse[0];
        const betaLocal = map.get("Beta")!.local[0];
        const betaInverse = map.get("Beta")!.inverse[0];

        expect(alphaLocal.propertyName).not.toBe(alphaInverse.propertyName);
        expect(betaLocal.propertyName).not.toBe(betaInverse.propertyName);
        expect(alphaLocal.propertyName).toBe(`beta_${shortHash("Alpha.betaId:local")}`);
        expect(alphaInverse.propertyName).toBe(`beta_${shortHash("Beta.alphaId:inverse")}`);
        expect(betaInverse.inversePropertyName).toBe(alphaLocal.propertyName);
        expect(betaLocal.inversePropertyName).toBe(alphaInverse.propertyName);
    });
});

describe("interfaceGen Payload interface", () => {
    it("emits standalone Payload interface without Omit and reuses enum type", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vex-payload-test-"));
        const outPath = path.join(tmpDir, "JournalEntry.gen.ts");

        const schema = makeSchema("JournalEntry", {
            _id: { type: "string", "x-format": "PrimaryUUID" },
            status: { type: "string", enum: ["draft", "posted"] },
            createdAt: { type: "string", "x-format": "Timestamp", default: "onCreateTimestamp" },
            updatedAt: { type: "string", "x-format": "Timestamp", default: "onUpdateTimestamp" },
        });
        schema.required = ["status"];

        try {
            await interfaceGen.compile(schema, outPath, undefined, [schema]);
            const content = fs.readFileSync(outPath, "utf8");

            expect(content).toContain("export interface PayloadJournalEntry {");
            expect(content).not.toContain("Omit<JournalEntry");
            expect(content).toContain("export enum JournalEntryStatusEnum {");
            const payloadBlock = content.slice(content.indexOf("export interface PayloadJournalEntry {"));
            expect(payloadBlock).toContain("status: JournalEntryStatusEnum;");
            expect(payloadBlock).not.toContain("_id");
            expect(payloadBlock).not.toContain("createdAt");
            expect(payloadBlock).not.toContain("updatedAt");
        }
        finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("emits named enum for array items.enum in interface, Payload, and TypeORM entity", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vex-array-enum-test-"));
        const interfacePath = path.join(tmpDir, "Contact.gen.ts");

        const schema = makeSchema("Contact", {
            _id: { type: "string", "x-format": "PrimaryUUID" },
            roles: {
                type: "array",
                items: {
                    type: "string",
                    enum: ["customer", "supplier", "employee"],
                },
            },
            createdAt: { type: "string", "x-format": "Timestamp", default: "onCreateTimestamp" },
        });
        schema.required = ["roles"];

        try {
            await interfaceGen.compile(schema, interfacePath, undefined, [schema]);
            const interfaceContent = fs.readFileSync(interfacePath, "utf8");

            expect(interfaceContent).toContain("export enum ContactRolesEnum {");
            expect(interfaceContent).toContain("roles: ContactRolesEnum[];");
            expect(interfaceContent).not.toContain('("customer" | "supplier" | "employee")[]');

            const payloadBlock = interfaceContent.slice(interfaceContent.indexOf("export interface PayloadContact {"));
            expect(payloadBlock).toContain("roles: ContactRolesEnum[];");

            await typeormEntityGen.compile({
                jsonSchema: schema,
                outDir: tmpDir,
                compilerOptions: {} as types.compilerOptions,
                allSchemas: [schema],
            });
            const modelContent = fs.readFileSync(path.join(tmpDir, "ContactModel.gen.ts"), "utf8");

            expect(modelContent).toContain('import { Contact, ContactRolesEnum } from "./../_types/Contact.gen";');
            expect(modelContent).not.toContain("ContactRolesEnum[] }");
            expect(modelContent).toContain('type: "enum"');
            expect(modelContent).toContain('enum: ["customer","supplier","employee"]');
            expect(modelContent).toContain('enumName: "ContactRolesEnum"');
            expect(modelContent).toContain("array: true");
            expect(modelContent).toContain("roles!: ContactRolesEnum[];");
        }
        finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
