import utils from "~/utils";
import log from "~/utils/logger";
import * as types from "~/types/types";
import { isolationRulesOf } from "~/preprocess/isolation";
import { assertDependentRegistries, dependentEntries } from "~/preprocess/projectMode";
import { assertNoDuplicateKeys, namedExportMerge } from "~/utils/registryMerge";

/**
 * Generates `_registry/DataIsolationRegistry.gen.ts` — a static map of entity class name →
 * isolation rules.
 *
 * The repository adapters read this registry and AND every rule into their queries with
 * the value resolved from the request context (`UserContext`). The registry is written for
 * every project, empty when no document declares a rule, so the adapters can import it
 * unconditionally.
 *
 * A project that embeds dependents merges their fragments into this file — the adapters only
 * ever run in the host, and they import one registry.
 */
export async function compile(options: {
    allSchemas: types.jsonSchema[];
    registryDir: string;
    compilerOptions?: types.compilerOptions;
}): Promise<void> {
    log.process("Data Isolation Registry");

    const entries: string[] = [];
    const ownKeys: string[] = [];

    for (const schema of options.allSchemas) {
        const documentName = schema["x-documentConfig"].documentName;
        const rules = isolationRulesOf(schema["x-documentConfig"]);
        if (rules.length === 0) continue;

        const ruleSource = rules
            .map(rule => `        { field: ${JSON.stringify(rule.field)}, source: ${JSON.stringify(rule.source)}, onMissing: ${JSON.stringify(rule.onMissing)} }`)
            .join(",\n");

        entries.push(`    "${documentName}Entity": [\n${ruleSource},\n    ]`);
        ownKeys.push(`${documentName}Entity`);
    }

    const outFile = `${options.registryDir}/DataIsolationRegistry.gen.ts`;
    const fragmentFile = "DataIsolationRegistry.gen.ts";
    const dependents = options.compilerOptions ? dependentEntries(options.compilerOptions) : [];

    if (options.compilerOptions) assertDependentRegistries(options.compilerOptions, "DataIsolationRegistry.gen.ts");

    assertNoDuplicateKeys(ownKeys, dependents, fragmentFile, "this project");

    const merge = namedExportMerge({
        outFile,
        fileName: fragmentFile,
        exportNames: ["entityIsolation"],
        entries: dependents,
    });
    const importLines = merge.imports.length > 0 ? `${merge.imports.join("\n")}\n\n` : "";
    const body = [...entries, ...merge.spreads.entityIsolation].join(",\n");

    const source = `// {{headerComment}}
${importLines}export type IsolationSource = "user._id" | "user.tenantId";
export type IsolationOnMissing = "skip" | "deny";

export interface DataIsolationEntry {
    field: string;
    source: IsolationSource;
    onMissing: IsolationOnMissing;
}

export const entityIsolation: Record<string, DataIsolationEntry[]> = {
${body}
};
`;

    utils.common.writeFile("Data Isolation Registry", outFile, utils.template.format(source));
}
