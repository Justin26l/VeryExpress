import fs from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { runGeneration } from "./helpers/generate";
import { scenariosDir } from "./helpers/paths";

/**
 * What a `dependent` project is allowed to contain.
 *
 * The golden files already pin the exact bytes; these assertions state the structural guarantees
 * that make the mode useful — no duplicated infrastructure, and no generated file nobody imports.
 */

const scenarioDir = path.join(scenariosDir, "sql-dependent");
const result = runGeneration(scenarioDir);
const systemDir = path.join(result.outDir, "src", "system");

afterAll(() => {
    fs.rmSync(result.workDir, { recursive: true, force: true });
});

function walk(root: string, prefix = ""): string[] {
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        return entry.isDirectory() ? walk(path.join(root, entry.name), relative) : [relative];
    });
}

/** Entry points the host imports, so they are allowed to have no importer inside the project. */
const ENTRY_POINTS = [/^_controllers\/[A-Za-z]+Controller\.gen\.ts$/, /^_registry\/.*\.gen\.ts$/];

function resolveSpecifier(fromFile: string, specifier: string): string | null {
    if (!specifier.startsWith(".")) return null;
    const target = path.resolve(path.dirname(fromFile), specifier);
    for (const candidate of [`${target}.ts`, path.join(target, "index.ts"), target]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
}

describe("dependent mode output", () => {
    it("generates its business surface", () => {
        expect(result.status).toBe(0);
        expect(walk(systemDir).sort()).toEqual([
            "_controllers/NoteController.gen.ts",
            "_controllers/TagController.gen.ts",
            "_controllers/_ControllerFactory.gen.ts",
            "_models/NoteModel.gen.ts",
            "_models/TagModel.gen.ts",
            "_registry/DataIsolationRegistry.gen.ts",
            "_registry/JoinWhitelistRegistry.gen.ts",
            "_registry/VexFieldRegistry.gen.ts",
            "_types/Note.gen.ts",
            "_types/SchemaName.gen.ts",
            "_types/Tag.gen.ts",
        ]);
    });

    it("contains no infrastructure the host owns", () => {
        for (const owned of ["_services", "_utils", "_routes", "_middlewares", "_roles", "_types/vex"]) {
            expect(fs.existsSync(path.join(systemDir, owned)), `${owned} must not be generated`).toBe(false);
        }
        for (const scaffold of ["package.json", "tsconfig.json", "Dockerfile", "tsoa.json", ".env", "scripts"]) {
            expect(fs.existsSync(path.join(result.outDir, scaffold)), `${scaffold} must not be generated`).toBe(false);
        }
    });

    it("has no unreferenced generated file", () => {
        const files = walk(systemDir).map(relative => path.join(systemDir, relative));
        const referenced = new Set<string>();

        for (const file of files) {
            const source = fs.readFileSync(file, "utf8");
            for (const match of source.matchAll(/(?:from\s+|import\s+)["']([^"']+)["']/g)) {
                const target = resolveSpecifier(file, match[1]);
                if (target) referenced.add(target);
            }
        }

        const orphans = files.filter(file => {
            const relative = path.relative(systemDir, file).replace(/\\/g, "/");
            return !referenced.has(file) && !ENTRY_POINTS.some(pattern => pattern.test(relative));
        });

        expect(orphans).toEqual([]);
    });

    it("imports its infrastructure from the host project", () => {
        const controller = fs.readFileSync(path.join(systemDir, "_controllers", "NoteController.gen.ts"), "utf8");

        expect(controller).toContain('from "../../../../host/src/system/_types/vex/index"');
        expect(controller).toContain('from "../../../../host/src/system/_services/VexDb.gen"');
        expect(controller).toContain('from "../../../../host/src/system/_middlewares/Authentication.gen"');
        expect(controller).toContain('from "../../../../host/src/system/_middlewares/JoinWhitelistMiddleware.gen"');
        expect(controller).toContain('from "../_models/NoteModel.gen"');
        expect(controller).toContain('from "../_types/Note.gen"');
        expect(controller).not.toContain('"../_services/VexDb.gen"');
    });

    it("emits registry fragments for the host to merge", () => {
        const fields = fs.readFileSync(path.join(systemDir, "_registry", "VexFieldRegistry.gen.ts"), "utf8");

        expect(fields).toContain('"NoteEntity"');
        expect(fields).not.toContain("vexUserIdField");
        expect(fields).not.toContain("showSoftDeleted");

        const isolation = fs.readFileSync(path.join(systemDir, "_registry", "DataIsolationRegistry.gen.ts"), "utf8");
        expect(isolation).toContain('"NoteEntity"');
    });

    it("records the host version it was generated against", () => {
        const meta = JSON.parse(fs.readFileSync(path.join(result.outDir, ".vex", "meta.json"), "utf8"));
        expect(typeof meta.hostVexVersion).toBe("string");
        expect(meta.hostVexVersion.length).toBeGreaterThan(0);
    });
});
