import utils from "~/utils";
import { resolveRelationsMap } from "~/utils/naming";
import * as types from "../types/types";

export function applyFkMetadata(documents: Array<{
    path: string;
    config: types.documentConfig;
    schema: types.jsonSchema;
}>): void {
    const schemaMap: { [key: string]: types.jsonSchema } = {};

    documents.forEach((document) => {
        document.schema.parentSchemas = {};
        document.schema.interface = { fkProps: [] };
        schemaMap[document.config.documentName] = document.schema;
    });

    const relationsMap = resolveRelationsMap(documents.map((doc) => doc.schema));

    documents.forEach((doc) => {
        const docName = doc.config.documentName;
        const resolved = relationsMap.get(docName);
        if (!resolved) return;

        doc.schema.interface = {
            fkProps: resolved.inverse.map((rel) => ({
                propName: rel.propertyName,
                interfaceName: utils.common.pascalCase(rel.sourceDoc),
                inversePropertyName: rel.inversePropertyName,
                relationType: rel.relationType,
                imports: [],
            })),
        };
    });

    // Auto-populate restApi.joinWhitelist with all relation names if not explicitly set, then write back to file
    documents.forEach((doc) => {
        if (doc.config.restApi.joinWhitelist == undefined) {
            const resolved = relationsMap.get(doc.config.documentName);
            const whitelist = collectAllRelationNames(resolved);
            doc.config.restApi.joinWhitelist = whitelist;
            doc.schema["x-documentConfig"].restApi.joinWhitelist = whitelist;
            writeApiJoinWhitelistToFile(doc.path, whitelist);
        }
    });
}

/**
 * Write computed restApi.joinWhitelist back into the JSON schema file on disk.
 * Preserves all other fields; only patches x-documentConfig.restApi.joinWhitelist.
 */
function writeApiJoinWhitelistToFile(schemaPath: string, whitelist: string[]): void {
    try {
        const schema = utils.jsonSchema.loadJsonSchema(schemaPath);
        schema["x-documentConfig"].restApi.joinWhitelist = whitelist;
        utils.common.writeFile("Json Schema restApi.joinWhitelist", schemaPath, JSON.stringify(schema, null, 4));
    }
    catch (err) {
        // non-fatal: runtime memory is already set; log but continue
        console.warn(`[warn] Failed to write restApi.joinWhitelist to ${schemaPath}:`, err);
    }
}

/**
 * Collect all resolved direct and reverse relation property names for a schema.
 */
function collectAllRelationNames(resolved?: { local: Array<{ propertyName: string }>; inverse: Array<{ propertyName: string }> }): string[] {
    if (!resolved) return [];
    const names = new Set<string>();
    for (const rel of resolved.local) names.add(rel.propertyName);
    for (const rel of resolved.inverse) names.add(rel.propertyName);
    return Array.from(names);
}