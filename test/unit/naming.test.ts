import { describe, it, expect } from "vitest";
import { resolveEnumNameMap, resolveRelationsMap, shortHash } from "~/utils/naming";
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
