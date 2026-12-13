import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import controllerTemplate from "../../src/generators/controller/controller.template";
import { checkConfigValid } from "../../src/utils/configChecker";
import {
    HOST_REQUIRED_FILES,
    assertDependentRegistries,
    assertHostFiles,
    dependentEntries,
    hostDir,
    importSpecifier,
    isDependent,
    projectMode,
    requireHostFile,
    scaffoldAppMode,
} from "../../src/preprocess/projectMode";
import type { compilerOptions } from "../../src/types/types";

const tempDirs: string[] = [];

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vex-mode-"));
    tempDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function baseOptions(rootDir: string): compilerOptions {
    return {
        rootDir,
        srcDir: path.join(rootDir, "src"),
        sysDir: path.join(rootDir, "src", "system"),
        jsonSchemaDir: path.join(rootDir, "jsonSchema"),
        openapiDir: path.join(rootDir, "src", "openapi"),
        dbType: "sql",
        generator: { commitBeforeGenerate: false },
        app: { enableSwagger: true, useUserSchema: false, allowApiCreateUpdate_id: false },
        auth: { localAuth: false, verifyOnly: true, deleteAccount: false, oauthProviders: {} },
    } as compilerOptions;
}

/** A host project with every generated file the dependent mode requires. */
function writeHost(root: string): void {
    for (const relative of HOST_REQUIRED_FILES) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "export {};\n");
    }
}

describe("projectMode", () => {
    it("treats a missing app.mode as standalone", () => {
        expect(projectMode(baseOptions("."))).toBe("standalone");
        expect(isDependent(baseOptions("."))).toBe(false);
    });

    it("reads app.mode dependent", () => {
        const options = baseOptions(".");
        options.app.mode = "dependent";
        expect(projectMode(options)).toBe("dependent");
        expect(isDependent(options)).toBe(true);
    });
});

describe("importSpecifier", () => {
    it("computes a relative path across directories and drops the extension", () => {
        expect(importSpecifier(
            "/project/out/src/system/_controllers/NoteController.gen.ts",
            "/project/host/src/system/_services/VexDb.gen.ts",
        )).toBe("../../../../host/src/system/_services/VexDb.gen");
    });

    it("prefixes ./ for a sibling file", () => {
        expect(importSpecifier(
            "/project/out/src/system/_controllers/NoteController.gen.ts",
            "/project/out/src/system/_controllers/_ControllerFactory.gen.ts",
        )).toBe("./_ControllerFactory.gen");
    });
});

describe("host resolution", () => {
    it("resolves hostDir against rootDir", () => {
        const root = tempDir();
        const options = baseOptions(path.join(root, "out"));
        options.app.mode = "dependent";
        options.app.hostDir = "../host";

        expect(hostDir(options)).toBe(path.join(root, "host"));
    });

    it("names the missing host file and its resolved path", () => {
        const root = tempDir();
        const options = baseOptions(root);
        options.app.mode = "dependent";
        options.app.hostDir = "./host";

        expect(() => assertHostFiles(options)).toThrow(/VexDb\.gen\.ts/);
        expect(() => assertHostFiles(options)).toThrow(new RegExp(path.join(root, "host").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });

    it("passes when the host has every required file", () => {
        const root = tempDir();
        const hostRoot = path.join(root, "host");
        writeHost(hostRoot);
        const options = baseOptions(root);
        options.app.mode = "dependent";
        options.app.hostDir = "./host";

        expect(() => assertHostFiles(options)).not.toThrow();
        expect(requireHostFile(options, "src/system/_services/VexDb.gen.ts")).toBe(
            path.join(hostRoot, "src/system/_services/VexDb.gen.ts"),
        );
    });

    it("rejects an optional host file that is absent", () => {
        const root = tempDir();
        writeHost(path.join(root, "host"));
        const options = baseOptions(root);
        options.app.mode = "dependent";
        options.app.hostDir = "./host";

        expect(() => requireHostFile(options, "src/system/_middlewares/TenantScope.gen.ts"))
            .toThrow(/TenantScope\.gen\.ts/);
    });
});

describe("dependentEntries", () => {
    it("derives a tag and the registry directory per entry", () => {
        const root = tempDir();
        const options = baseOptions(path.join(root, "out"));
        options.app.dependents = ["../modules/notes"];

        expect(dependentEntries(options)).toEqual([{
            tag: "notes",
            registryDir: path.join(root, "modules", "notes", "src", "system", "_registry"),
        }]);
    });

    it("keeps tags unique when two dependents share a directory name", () => {
        const root = tempDir();
        const options = baseOptions(root);
        options.app.dependents = ["./modules/notes", "./other/notes"];

        expect(dependentEntries(options).map(entry => entry.tag)).toEqual(["notes", "notes_2"]);
    });

    it("fails when a registered dependent has no registry file", () => {
        const root = tempDir();
        const options = baseOptions(root);
        options.app.dependents = ["./modules/notes"];

        expect(() => assertDependentRegistries(options, "VexFieldRegistry.gen.ts"))
            .toThrow(/Generate each dependent project/);
    });
});

describe("scaffoldAppMode", () => {
    it("writes the placeholder values kept for editing", () => {
        const options = baseOptions(tempDir());
        scaffoldAppMode(options);

        expect(options.app.mode).toBe("dependent");
        expect(options.app.hostDir).toBe("path-to-dir-app.mode-host");
        expect(options.app.dependents).toEqual(["path-to-dependents-dir"]);
    });

    it("keeps the other app keys untouched", () => {
        const options = baseOptions(tempDir());
        options.app.enableSwagger = false;
        scaffoldAppMode(options);

        expect(options.app.enableSwagger).toBe(false);
        expect(options.app.useUserSchema).toBe(false);
    });

    it("fails generation on an untouched placeholder, naming the path", () => {
        const options = baseOptions(tempDir());
        scaffoldAppMode(options);

        expect(() => assertHostFiles(options)).toThrow(/path-to-dir-app\.mode-host/);
    });
});

describe("checkConfigValid for app.mode", () => {
    it("rejects an unknown mode", () => {
        const options = baseOptions(tempDir());
        (options.app as Record<string, unknown>).mode = "headless";

        expect(() => checkConfigValid(options)).toThrow(/app\.mode must be/);
    });

    it("requires hostDir in dependent mode", () => {
        const options = baseOptions(tempDir());
        options.app.mode = "dependent";

        expect(() => checkConfigValid(options)).toThrow(/app\.hostDir is missing/);
    });

    it("rejects a project hosting itself", () => {
        const options = baseOptions(tempDir());
        options.app.mode = "dependent";
        options.app.hostDir = ".";

        expect(() => checkConfigValid(options)).toThrow(/cannot host itself/);
    });

    it("rejects a sign-in method in dependent mode", () => {
        const root = tempDir();
        writeHost(path.join(root, "host"));
        const options = baseOptions(root);
        options.app.mode = "dependent";
        options.app.hostDir = "./host";
        options.auth.verifyOnly = false;
        options.auth.localAuth = true;

        expect(() => checkConfigValid(options)).toThrow(/only verifies tokens/);
    });

    it("rejects a tenant mode that needs the tenant endpoints", () => {
        const root = tempDir();
        writeHost(path.join(root, "host"));
        const options = baseOptions(root);
        options.app.mode = "dependent";
        options.app.hostDir = "./host";
        options.tenant = { enable: true, IsolationMode: "option" };

        expect(() => checkConfigValid(options)).toThrow(/Use "preSelect"/);
    });

    it("accepts a dependent project that only verifies tokens", () => {
        const root = tempDir();
        writeHost(path.join(root, "host"));
        const options = baseOptions(root);
        options.app.mode = "dependent";
        options.app.hostDir = "./host";
        options.tenant = { enable: true, IsolationMode: "preSelect" };

        expect(() => checkConfigValid(options)).not.toThrow();
    });
});

describe("controllerTemplate imports", () => {
    const common = {
        modelPath: "../_models/NoteModel.gen",
        typePath: "../_types/Note.gen",
        documentName: "Note",
        routePath: "note",
        fields: [],
        idType: "string",
        restApiMethods: ["get", "post"],
        restApiJoinWhitelist: true,
        requestManagedFields: [],
    };

    it("imports infrastructure from sibling directories by default", () => {
        const source = controllerTemplate({ ...common, compilerOptions: baseOptions(".") });

        expect(source).toContain('from "../_types/vex"');
        expect(source).toContain('from "../_services/VexDb.gen"');
        expect(source).toContain('from "../_middlewares/JoinWhitelistMiddleware.gen"');
    });

    it("renders the host specifiers it is given", () => {
        const source = controllerTemplate({
            ...common,
            compilerOptions: baseOptions("."),
            imports: {
                vexTypes: "../../host/src/system/_types/vex/index",
                vexDb: "../../host/src/system/_services/VexDb.gen",
                joinWhitelist: "../../host/src/system/_middlewares/JoinWhitelistMiddleware.gen",
            },
        });

        expect(source).toContain('from "../../host/src/system/_types/vex/index"');
        expect(source).toContain('from "../../host/src/system/_services/VexDb.gen"');
        expect(source).toContain('from "../../host/src/system/_middlewares/JoinWhitelistMiddleware.gen"');
        expect(source).not.toContain('"../_types/vex"');
    });
});
