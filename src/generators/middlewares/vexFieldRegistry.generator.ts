import utils from "~/utils";
import * as utilsGenerator from "~/utils/generator";
import log from "~/utils/logger";
import * as types from "~/types/types";
import { collectVexFields, findUserIdIdentity } from "~/preprocess/auditFields";
import { collectSoftDeleteEntities } from "~/preprocess/softDelete";
import { assertDependentRegistries, dependentEntries, isDependent } from "~/preprocess/projectMode";
import { assertNoDuplicateKeys, namedExportMerge } from "~/utils/registryMerge";

/**
 * Generates `_registry/VexFieldRegistry.gen.ts` — the runtime contract for framework-managed fields.
 *
 * - `entityVexFields`: entity class name → fields the adapter must strip and then
 *   fill on the matching write phase.
 * - `vexUserIdField`: the single field tagged x-vexData "userId"; the token and the
 *   request context read the identity value from it.
 * - `entitySoftDeleteFields`: entity class name → the boolean field carrying its
 *   soft-delete marker (`x-vexData: "softDelete"`).
 * - `showSoftDeleted`: `app.showSoftDeleted` baked in as a constant, i.e. whether the
 *   adapters hide marked rows.
 *
 * The TypeORM and Mongoose adapters read this registry at runtime, and so does the generated
 * account-state guard. See docs/features/auditFields.md and docs/features/accountDeletion.md.
 *
 * A dependent project emits only the two maps: it runs no adapter and mints no token, so the
 * identity field and the soft-delete policy stay properties of the host project.
 */
export async function compile(options: {
    allSchemas: types.jsonSchema[];
    documents?: { path: string, schema: types.jsonSchema }[];
    registryDir: string;
    compilerOptions?: types.compilerOptions;
}): Promise<void> {
    log.process("Vex Field Registry");

    const entries: string[] = [];
    const ownKeys: string[] = [];

    for (const schema of options.allSchemas) {
        const documentName = schema["x-documentConfig"].documentName;
        const fields = collectVexFields(schema);
        if (fields.length === 0) continue;

        const fieldEntries = fields.map(f => `        { field: "${f.field}", type: "${f.type}" }`);
        entries.push(`    "${documentName}Entity": [\n${fieldEntries.join(",\n")}\n    ]`);
        ownKeys.push(`${documentName}Entity`);
    }

    const identity = options.documents ? findUserIdIdentity(options.documents) : undefined;
    const userIdField = identity ? identity.field : "_id";

    // soft delete — only entities that declare a marker, so the adapter check stays a map lookup
    const softDeleteEntities = options.documents ? collectSoftDeleteEntities(options.documents) : [];
    const softDeleteEntries = softDeleteEntities.map(
        entity => `    "${entity.documentName}Entity": "${entity.field}"`
    );
    ownKeys.push(...softDeleteEntities.map(entity => `${entity.documentName}Entity`));

    const outFile = `${options.registryDir}/VexFieldRegistry.gen.ts`;
    const compilerOptions = options.compilerOptions;
    const dependents = compilerOptions ? dependentEntries(compilerOptions) : [];
    const fragmentFile = "VexFieldRegistry.gen.ts";

    if (options.compilerOptions) assertDependentRegistries(options.compilerOptions, "VexFieldRegistry.gen.ts");

    assertNoDuplicateKeys(ownKeys, dependents, fragmentFile, "this project");

    const merge = namedExportMerge({
        outFile,
        fileName: fragmentFile,
        exportNames: ["entityVexFields", "entitySoftDeleteFields"],
        entries: dependents,
    });
    const importLines = merge.imports.length > 0 ? `${merge.imports.join("\n")}\n\n` : "";

    const entityVexFieldsBody = [...entries, ...merge.spreads.entityVexFields].join(",\n");
    const softDeleteBody = [...softDeleteEntries, ...merge.spreads.entitySoftDeleteFields].join(",\n");

    const dependent = compilerOptions ? isDependent(compilerOptions) : false;
    const identityBlock = dependent
        ? ""
        : `
/**
 * Field tagged \`x-vexData: "userId"\` — where the identity value (createdBy / updatedBy) comes from.
 * Falls back to "_id" when no schema tags one.
 */
export const vexUserIdField = "${userIdField}";

${showSoftDeletedComment(compilerOptions)}
export const showSoftDeleted = ${showSoftDeleted(compilerOptions)};
`;

    const source = `// {{headerComment}}
${importLines}export type VexFieldType =
    | "onCreateTimestamp"
    | "onCreateUnixTimestamp"
    | "onUpdateTimestamp"
    | "onUpdateUnixTimestamp"
    | "onCreateUserId"
    | "onUpdateUserId";

export interface VexFieldEntry {
    field: string;
    type: VexFieldType;
}

/**
 * Fields the DB layer owns per entity. Declared with the reserved \`default\` keywords in the
 * JSON Schema; stripped from client input and filled by the repository adapter.
 */
export const entityVexFields: Record<string, VexFieldEntry[]> = {
${entityVexFieldsBody}
};

/**
 * Entity class name → the boolean field carrying its soft-delete marker
 * (\`x-vexData: "softDelete"\`). Empty when no schema declares one.
 */
export const entitySoftDeleteFields: Record<string, string> = {
${softDeleteBody}
};
${identityBlock}`;

    utils.common.writeFile("Vex Field Registry", outFile, utils.template.format(source));
}

function showSoftDeleted(compilerOptions?: types.compilerOptions): boolean {
    return compilerOptions ? utilsGenerator.isShowSoftDeleted(compilerOptions) : false;
}

function showSoftDeletedComment(compilerOptions?: types.compilerOptions): string {
    return showSoftDeleted(compilerOptions)
        ? "// WARNING: app.showSoftDeleted is ON — soft-deleted rows are visible to every query,\n" +
          "// are writable through the ordinary CRUD path again, and the account-state guard still\n" +
          "// rejects tombstoned identities because it reads the marker value directly."
        : "// app.showSoftDeleted is off (default) — the repository hides soft-deleted rows.";
}

export default { compile };
