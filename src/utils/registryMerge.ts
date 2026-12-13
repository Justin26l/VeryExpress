import fs from "fs";

import { DependentEntry, importSpecifier } from "~/preprocess/projectMode";

/**
 * Registry files are generated per project from that project's schemas. A project that embeds
 * dependents merges their registry fragments into its own file, so the runtime consumer (an
 * adapter or a middleware) keeps importing one registry. See docs/plan/dependent-mode.md §7.
 */

/** Keys the generator writes as four-space-indented quoted object keys. */
const REGISTRY_KEY_PATTERN = /^ {4}"([^"]+)":/gm;

export function registryKeys(file: string): string[] {
    const source = fs.readFileSync(file, "utf8");
    return [...source.matchAll(REGISTRY_KEY_PATTERN)].map(match => match[1]);
}

/**
 * Two projects declaring the same entity would silently clobber one another's audit or isolation
 * fields during the spread, so the collision is a generation error.
 */
export function assertNoDuplicateKeys(
    ownKeys: string[],
    entries: DependentEntry[],
    fileName: string,
    ownerLabel: string,
): void {
    // An entity name legitimately appears in several maps of the same file (audit fields and the
    // soft-delete marker), so each source is deduplicated before it is compared to the others.
    const seen = new Map<string, string>();
    for (const key of new Set(ownKeys)) seen.set(key, ownerLabel);

    for (const entry of entries) {
        const file = `${entry.registryDir}/${fileName}`;
        for (const key of new Set(registryKeys(file))) {
            const previous = seen.get(key);
            if (previous) {
                throw new Error(
                    `"${key}" is declared by both ${previous} and dependent "${entry.tag}" (${file}). ` +
                    `Entity names come from document names, so two projects cannot generate the same ` +
                    `one — rename the document in one of them.`,
                );
            }
            seen.set(key, `dependent "${entry.tag}" (${file})`);
        }
    }
}

export interface RegistryMergeLines {
    /** Import statements for the dependent fragments, one per dependent. */
    imports: string[];
    /** Spread expressions per exported name, in declaration order. */
    spreads: Record<string, string[]>;
}

/**
 * Alias each dependent's named exports as `<tag>_<exportName>` and spread them in declaration order.
 *
 * Static imports mean a missing or renamed export fails the host's `tsc` run; a runtime
 * registration would fail silently instead.
 */
export function namedExportMerge(options: {
    outFile: string;
    fileName: string;
    exportNames: string[];
    entries: DependentEntry[];
}): RegistryMergeLines {
    const imports: string[] = [];
    const spreads: Record<string, string[]> = {};
    for (const exportName of options.exportNames) spreads[exportName] = [];

    for (const entry of options.entries) {
        const specifier = importSpecifier(options.outFile, `${entry.registryDir}/${options.fileName}`);
        const aliases = options.exportNames.map(exportName => {
            const alias = `${entry.tag}_${exportName}`;
            spreads[exportName].push(`    ...${alias}`);
            return `${exportName} as ${alias}`;
        });
        imports.push(`import { ${aliases.join(", ")} } from "${specifier}";`);
    }

    return { imports, spreads };
}

/** Same as `namedExportMerge`, for a registry file that keeps a default export. */
export function defaultExportMerge(options: {
    outFile: string;
    fileName: string;
    entries: DependentEntry[];
}): RegistryMergeLines {
    const imports: string[] = [];
    const spreads: string[] = [];

    for (const entry of options.entries) {
        const alias = `${entry.tag}_joinWhitelistRegistry`;
        const specifier = importSpecifier(options.outFile, `${entry.registryDir}/${options.fileName}`);
        imports.push(`import ${alias} from "${specifier}";`);
        spreads.push(`    ...${alias}`);
    }

    return { imports, spreads: { default: spreads } };
}

export default {
    registryKeys,
    assertNoDuplicateKeys,
    namedExportMerge,
    defaultExportMerge,
};
