import utils from "~/utils";
import log from "~/utils/logger";
import * as types from "~/types/types";
import { assertDependentRegistries, dependentEntries } from "~/preprocess/projectMode";
import { assertNoDuplicateKeys, defaultExportMerge } from "~/utils/registryMerge";

/**
 * Generates `_registry/JoinWhitelistRegistry.gen.ts` — a static object mapping
 * documentName → { relationName → relatedDocumentName }.
 *
 * Imported by JoinWhitelistMiddleware to validate join paths without
 * requiring each controller to call register() at runtime.
 *
 * A project that embeds dependents merges their fragments into this file; the middleware only
 * ever runs in the host.
 */
export async function compile(options: {
    allSchemas: types.jsonSchema[];
    registryDir: string;
    compilerOptions?: types.compilerOptions;
}): Promise<void> {
    log.process("JoinWhitelist Registry");

    const registryEntries = options.allSchemas
        .map(schema => {
            const documentName = schema["x-documentConfig"].documentName;
            const relationMap = buildRelationMap(schema);
            return { documentName, relationMap };
        })
        .filter(entry => Object.keys(entry.relationMap).length > 0);

    const entriesSource = registryEntries
        .map(({ documentName, relationMap }) =>
            `    "${documentName}": ${JSON.stringify(relationMap)}`
        );

    const outFile = `${options.registryDir}/JoinWhitelistRegistry.gen.ts`;
    const fragmentFile = "JoinWhitelistRegistry.gen.ts";
    const dependents = options.compilerOptions ? dependentEntries(options.compilerOptions) : [];

    if (options.compilerOptions) assertDependentRegistries(options.compilerOptions, "JoinWhitelistRegistry.gen.ts");

    assertNoDuplicateKeys(
        registryEntries.map(entry => entry.documentName),
        dependents,
        fragmentFile,
        "this project",
    );

    const merge = defaultExportMerge({ outFile, fileName: fragmentFile, entries: dependents });
    const importLines = merge.imports.length > 0 ? `${merge.imports.join("\n")}\n\n` : "";
    const body = [...entriesSource, ...merge.spreads.default].join(",\n");

    const source = `// {{headerComment}}
${importLines}const joinWhitelistRegistry: Record<string, Record<string, string>> = {
${body}
};

export default joinWhitelistRegistry;
`;

    utils.common.writeFile("JoinWhitelist Registry", outFile, utils.template.format(source));
}

/**
 * Build a map of { relationName → relatedDocumentName } for a schema,
 * filtered by restApi.joinWhitelist if present.
 */
export function buildRelationMap(schema: types.jsonSchema): Record<string, string> {
    const whitelist = schema["x-documentConfig"].restApi.joinWhitelist;
    const whitelistSet = whitelist ? new Set(whitelist) : null;

    const map: Record<string, string> = {};

    // local FK properties on this schema
    for (const prop of Object.values(schema.properties ?? {})) {
        const fk = (prop as types.jsonSchemaPropsItem)["x-foreignKey"];
        if (fk) {
            const relationName = utils.common.camelCase(fk.schemaName);
            if (!whitelistSet || whitelistSet.has(relationName)) {
                map[relationName] = fk.schemaName;
            }
        }
    }

    // reverse FK relations populated by preprocess
    for (const fkProp of schema.interface?.fkProps ?? []) {
        const relationName = utils.common.camelCase(fkProp.propName);
        if (!whitelistSet || whitelistSet.has(relationName)) {
            map[relationName] = fkProp.interfaceName;
        }
    }

    return map;
}