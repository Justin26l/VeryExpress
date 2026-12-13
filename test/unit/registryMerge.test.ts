import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
    assertNoDuplicateKeys,
    defaultExportMerge,
    namedExportMerge,
    registryKeys,
} from "../../src/utils/registryMerge";

const tempDirs: string[] = [];

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vex-registry-"));
    tempDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** One dependent project with the three registry fragments. */
function writeDependent(root: string, tag: string, keys: { fields?: string[], isolation?: string[], join?: string[] }): void {
    const dir = path.join(root, tag, "src/system/_registry");
    fs.mkdirSync(dir, { recursive: true });

    const fieldEntries = (keys.fields ?? []).map(key => `    "${key}": []`).join(",\n");
    fs.writeFileSync(path.join(dir, "VexFieldRegistry.gen.ts"), `export const entityVexFields = {\n${fieldEntries}\n};\n`);

    const isolationEntries = (keys.isolation ?? []).map(key => `    "${key}": []`).join(",\n");
    fs.writeFileSync(path.join(dir, "DataIsolationRegistry.gen.ts"), `export const entityIsolation = {\n${isolationEntries}\n};\n`);

    const joinEntries = (keys.join ?? []).map(key => `    "${key}": { "tag": "Tag" }`).join(",\n");
    fs.writeFileSync(path.join(dir, "JoinWhitelistRegistry.gen.ts"), `const joinWhitelistRegistry = {\n${joinEntries}\n};\nexport default joinWhitelistRegistry;\n`);
}

function entry(root: string, tag: string): { tag: string, registryDir: string } {
    return { tag, registryDir: path.join(root, tag, "src/system/_registry") };
}

describe("registryKeys", () => {
    it("reads the generated four-space-indented keys", () => {
        const root = tempDir();
        writeDependent(root, "notes", { fields: ["NoteEntity"], isolation: ["NoteEntity"] });

        expect(registryKeys(path.join(root, "notes/src/system/_registry/VexFieldRegistry.gen.ts")))
            .toEqual(["NoteEntity"]);
    });
});

describe("namedExportMerge", () => {
    it("aliases each dependent export and imports the fragment", () => {
        const root = tempDir();
        writeDependent(root, "notes", {});
        const outFile = path.join(root, "out/src/system/_registry/VexFieldRegistry.gen.ts");

        const merge = namedExportMerge({
            outFile,
            fileName: "VexFieldRegistry.gen.ts",
            exportNames: ["entityVexFields", "entitySoftDeleteFields"],
            entries: [entry(root, "notes")],
        });

        expect(merge.imports).toEqual([
            `import { entityVexFields as notes_entityVexFields, entitySoftDeleteFields as notes_entitySoftDeleteFields } from "../../../../notes/src/system/_registry/VexFieldRegistry.gen";`,
        ]);
        expect(merge.spreads.entityVexFields).toEqual(["    ...notes_entityVexFields"]);
        expect(merge.spreads.entitySoftDeleteFields).toEqual(["    ...notes_entitySoftDeleteFields"]);
    });

    it("keeps declaration order for several dependents", () => {
        const root = tempDir();
        writeDependent(root, "alpha", {});
        writeDependent(root, "beta", {});
        const outFile = path.join(root, "out/src/system/_registry/DataIsolationRegistry.gen.ts");

        const merge = namedExportMerge({
            outFile,
            fileName: "DataIsolationRegistry.gen.ts",
            exportNames: ["entityIsolation"],
            entries: [entry(root, "alpha"), entry(root, "beta")],
        });

        expect(merge.spreads.entityIsolation).toEqual(["    ...alpha_entityIsolation", "    ...beta_entityIsolation"]);
    });
});

describe("defaultExportMerge", () => {
    it("imports the default export under a tag-derived name", () => {
        const root = tempDir();
        writeDependent(root, "notes", {});
        const outFile = path.join(root, "out/src/system/_registry/JoinWhitelistRegistry.gen.ts");

        const merge = defaultExportMerge({
            outFile,
            fileName: "JoinWhitelistRegistry.gen.ts",
            entries: [entry(root, "notes")],
        });

        expect(merge.imports).toEqual([
            `import notes_joinWhitelistRegistry from "../../../../notes/src/system/_registry/JoinWhitelistRegistry.gen";`,
        ]);
        expect(merge.spreads.default).toEqual(["    ...notes_joinWhitelistRegistry"]);
    });
});

describe("assertNoDuplicateKeys", () => {
    it("passes when every source declares different entities", () => {
        const root = tempDir();
        writeDependent(root, "notes", { fields: ["NoteEntity"] });

        expect(() => assertNoDuplicateKeys(
            ["TaskEntity"],
            [entry(root, "notes")],
            "VexFieldRegistry.gen.ts",
            "this project",
        )).not.toThrow();
    });

    it("fails when this project and a dependent declare the same entity", () => {
        const root = tempDir();
        writeDependent(root, "notes", { fields: ["NoteEntity"] });

        expect(() => assertNoDuplicateKeys(
            ["NoteEntity"],
            [entry(root, "notes")],
            "VexFieldRegistry.gen.ts",
            "this project",
        )).toThrow(/declared by both this project and dependent "notes"/);
    });

    it("fails when two dependents declare the same entity", () => {
        const root = tempDir();
        writeDependent(root, "alpha", { isolation: ["NoteEntity"] });
        writeDependent(root, "beta", { isolation: ["NoteEntity"] });

        expect(() => assertNoDuplicateKeys(
            [],
            [entry(root, "alpha"), entry(root, "beta")],
            "DataIsolationRegistry.gen.ts",
            "this project",
        )).toThrow(/dependent "alpha".*dependent "beta"/s);
    });

    it("allows the same entity to appear in two maps of one dependent file", () => {
        const root = tempDir();
        writeDependent(root, "notes", { fields: ["NoteEntity"], isolation: ["NoteEntity"] });

        expect(() => assertNoDuplicateKeys(
            ["TaskEntity"],
            [entry(root, "notes")],
            "VexFieldRegistry.gen.ts",
            "this project",
        )).not.toThrow();
    });
});
