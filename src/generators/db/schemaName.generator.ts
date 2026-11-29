import utils from "~/utils";
import log from "~/utils/logger";
import * as types from "~/types/types";

/**
 * Generates `_types/SchemaName.gen.ts` — the union of every `x-documentConfig.schema` plus the same
 * values as a runtime list.
 *
 * Written only when a document declares a schema: with none declared there is nothing to name, and
 * the file would change the output of every existing project.
 */
export function collectDeclaredSchemas(schemas: types.jsonSchema[]): string[] {
    const declared = new Set<string>();
    for (const schema of schemas) {
        const name = schema["x-documentConfig"]?.schema;
        if (name) declared.add(name);
    }
    return [...declared].sort();
}

export function schemaNameTemplate(schemas: string[]): string {
    const literals = schemas.map(name => JSON.stringify(name));
    const union = literals.join(" | ");
    const members = literals.map(literal => `    ${literal} = ${literal},`).join("\n");
    return `// {{headerComment}}
/** PostgreSQL schemas declared by x-documentConfig.schema */
export type SchemaName = ${union};

export enum vexDbSchemas {
${members}
}
`;
}

export async function compile(options: {
    schemas: types.jsonSchema[];
    typeDir: string;
    compilerOptions: types.compilerOptions;
}): Promise<void> {
    if (options.compilerOptions.dbType !== "sql") return;

    const declared = collectDeclaredSchemas(options.schemas);
    if (declared.length === 0) return;

    log.process("Types : SchemaName");
    utils.common.writeFile(
        "SchemaName",
        `${options.typeDir}/SchemaName.gen.ts`,
        schemaNameTemplate(declared),
    );
}

export default { compile, collectDeclaredSchemas, schemaNameTemplate };
