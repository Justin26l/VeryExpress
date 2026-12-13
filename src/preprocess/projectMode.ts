import fs from "fs";
import path from "path";

import * as types from "~/types/types";

/**
 * Project mode: who owns the runtime infrastructure.
 *
 * `standalone` is a deployable app. `dependent` is a project embedded in a host project: it keeps
 * its schemas, controllers, entities and types, and imports the host's database access,
 * middleware and types instead of containing copies. See docs/plan/dependent-mode.md.
 */
export function projectMode(options: types.compilerOptions): types.ProjectMode {
    return options.app?.mode ?? "standalone";
}

export function isDependent(options: types.compilerOptions): boolean {
    return projectMode(options) === "dependent";
}

/** Files the host must have generated before a dependent project can import from it. */
export const HOST_REQUIRED_FILES: string[] = [
    "src/system/_services/VexDb.gen.ts",
    "src/system/_middlewares/Authentication.gen.ts",
    "src/system/_middlewares/JoinWhitelistMiddleware.gen.ts",
    "src/system/_types/vex/index.ts",
];

/** Absolute path of the host project root. Only meaningful in dependent mode. */
export function hostDir(options: types.compilerOptions): string {
    const configured = options.app?.hostDir;
    if (!configured) {
        throw new Error(
            `vex.config app.mode is "dependent" but app.hostDir is missing — it names the host ` +
            `project root, relative to rootDir "${options.rootDir}".`,
        );
    }
    return path.resolve(options.rootDir, configured);
}

/** Absolute path of a file inside the host project. */
export function hostFile(options: types.compilerOptions, relative: string): string {
    return path.resolve(hostDir(options), relative);
}

/**
 * Absolute path of a host file this generation depends on, after proving it exists.
 *
 * An import that points nowhere becomes a TypeScript error in the host build, far from the
 * generator run that produced it; failing here names both the host file and the resolved path.
 */
export function requireHostFile(options: types.compilerOptions, relative: string): string {
    const file = hostFile(options, relative);
    if (!fs.existsSync(file)) {
        throw new Error(
            `app.mode is "dependent" and needs "${relative}" in the host project, but ` +
            `"${file}" does not exist. Generate the host project first.`,
        );
    }
    return file;
}

/**
 * Fail before generating anything when the host is not usable.
 *
 * A missing host file would otherwise become an unresolved import in the generated controllers,
 * surfacing much later as a TypeScript error in the host build.
 */
export function assertHostFiles(options: types.compilerOptions): void {
    const root = hostDir(options);
    const missing = HOST_REQUIRED_FILES.filter(relative => !fs.existsSync(path.resolve(root, relative)));

    if (missing.length === 0) return;

    throw new Error(
        `app.mode is "dependent" but the host project at "${root}" is missing ${missing.length} ` +
        `generated file(s): ` +
        missing.map(relative => `"${relative}" (resolved: ${path.resolve(root, relative)})`).join("; ") +
        `. Generate the host project first.`,
    );
}

/**
 * Import specifier pointing from one generated file to another.
 *
 * The specifier is relative, so the host's own tsconfig resolves it with no path alias, and a
 * project stays relocatable — the next generation recomputes it.
 */
export function importSpecifier(fromFile: string, targetFile: string): string {
    const from = fromFile.replace(/\\/g, "/");
    const target = targetFile.replace(/\\/g, "/");
    const relative = path.posix.relative(path.posix.dirname(from), target).replace(/\.ts$/, "");

    return relative.startsWith(".") ? relative : `./${relative}`;
}

/**
 * Placeholder values `vex -i appmode` writes into `vex.config.json`.
 *
 * The command deliberately carries no value arguments: it scaffolds the keys so they can be edited
 * in place, which is cheaper than remembering three key names and their shapes. Generation on an
 * untouched scaffold fails at the host checks, naming the placeholder path.
 */
export const APP_MODE_PLACEHOLDERS = {
    mode: "dependent",
    hostDir: "path-to-dir-app.mode-host",
    dependents: ["path-to-dependents-dir"],
} as const;

export function scaffoldAppMode(options: types.compilerOptions): void {
    options.app = options.app ?? ({} as types.compilerOptions["app"]);
    options.app.mode = APP_MODE_PLACEHOLDERS.mode;
    options.app.hostDir = APP_MODE_PLACEHOLDERS.hostDir;
    options.app.dependents = [...APP_MODE_PLACEHOLDERS.dependents];
}

export interface DependentEntry {
    /** Identifier prefix used to alias this dependent's registry exports. */
    tag: string;
    /** Directory holding the dependent's generated `_registry/` files. */
    registryDir: string;
}

/** Normalize a directory name into a TypeScript identifier fragment. */
function tagOf(name: string, used: Set<string>, index: number): string {
    const base = name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
    const candidate = /^[A-Za-z_]/.test(base) ? base : `dependent_${index}`;
    if (!used.has(candidate)) {
        used.add(candidate);
        return candidate;
    }

    let suffix = 2;
    while (used.has(`${candidate}_${suffix}`)) suffix++;
    used.add(`${candidate}_${suffix}`);
    return `${candidate}_${suffix}`;
}

/**
 * The projects registered under `app.dependents`, in declaration order.
 *
 * A dependent may register its own dependents; the registry merge composes per level, so the same
 * lookup serves a host and a middle project.
 */
export function dependentEntries(options: types.compilerOptions): DependentEntry[] {
    const configured = options.app?.dependents;
    if (!Array.isArray(configured) || configured.length === 0) return [];

    const used = new Set<string>();
    return configured.map((entry, index) => {
        const root = path.resolve(options.rootDir, entry);
        return {
            tag: tagOf(path.basename(root), used, index),
            registryDir: path.resolve(root, "src", "system", "_registry"),
        };
    });
}

/** Assert every registered dependent has generated its registry files. */
export function assertDependentRegistries(options: types.compilerOptions, fileName: string): void {
    const missing = dependentEntries(options)
        .map(entry => path.join(entry.registryDir, fileName))
        .filter(file => !fs.existsSync(file));

    if (missing.length === 0) return;

    throw new Error(
        `vex.config app.dependents lists ${missing.length} project(s) whose registry file is ` +
        `missing: ${missing.map(file => `"${file}"`).join(", ")}. ` +
        `Generate each dependent project before the project that embeds it.`,
    );
}

export default {
    projectMode,
    isDependent,
    hostDir,
    hostFile,
    requireHostFile,
    assertHostFiles,
    importSpecifier,
    dependentEntries,
    assertDependentRegistries,
    scaffoldAppMode,
    APP_MODE_PLACEHOLDERS,
    HOST_REQUIRED_FILES,
};
