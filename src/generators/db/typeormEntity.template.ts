import * as typeormModel from "../../types/typeormModel";
import utils from "../../utils";

// ─── @Column args builder ─────────────────────────────────────────────────────

/**
 * Serialize a plain-value args object to a TypeORM @Column({...}) string.
 * rawArgs entries are emitted as-is (unquoted), for values like transformer objects.
 */
function serializeArgs(obj: Record<string, unknown>, rawArgs?: Record<string, string>): string {
    const entries = Object.entries(obj)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
    const rawEntries = Object.entries(rawArgs ?? {}).map(([k, v]) => `${k}: ${v}`);
    return `{${[...entries, ...rawEntries].join(", ")}}`;
}

function buildColumnArgs(col: typeormModel.ColumnDef): string {
    const args: Record<string, unknown> = {
        type:      col.dbType,
        nullable:  col.nullable,
        unique:    col.isUnique || undefined,
        comment:   col.comment,
        // length — varchar/char only; text is unbounded
        length:    ["varchar", "char"].includes(col.dbType) ? col.length : undefined,
        // decimal precision/scale
        precision: col.precision,
        scale:     col.scale,
        // enum — values array causes TypeORM to create a pg ENUM type
        enum:      col.enumValues,
        // enumName — explicit name prevents cross-entity naming conflicts
        enumName:  col.enumName,
        // array — PostgreSQL native array support
        array:     col.isArray || undefined,
        // unsigned — respected by MySQL driver; ignored by PG
        unsigned:  col.unsigned || undefined,
        // default — SQL default value
        default:   col.defaultValue,
    };
    // bigint: PG driver returns string; transformer coerces to JS number
    // timestamptz: driver returns a Date; keep the string (ISO-8601) contract the API and
    // its generated interfaces already expose
    const transformers: string[] = [];
    if (col.needsBigintTransformer) {
        transformers.push("{ to: (v: number) => v, from: (v: string) => Number(v) }");
    }
    if (col.needsTimestampTransformer) {
        transformers.push("{ to: (v: string) => v, from: (v: Date) => (v instanceof Date ? v.toISOString() : v) }");
    }
    // bytea: the API contract is a base64 string, the column holds raw bytes
    if (col.needsBase64Transformer) {
        transformers.push("{ to: (v: string | null) => (v == null ? v : Buffer.from(v, \"base64\")), from: (v: Buffer | null) => (v == null ? v : v.toString(\"base64\")) }");
    }
    const rawArgs = transformers.length > 0
        ? { transformer: transformers.length === 1 ? transformers[0] : `[${transformers.join(", ")}]` }
        : undefined;
    return serializeArgs(args, rawArgs);
}

// ─── Template ─────────────────────────────────────────────────────────────────

export default function typeormEntityTemplate(options: {
    documentName: string,
    tableName: string,
    schema?: string,
    uniqueIndexes?: string[][],
    columns: typeormModel.ColumnDef[],
    manyToOneRelations?: typeormModel.ManyToOneRelation[],
    oneToManyRelations?: typeormModel.OneToManyRelation[],
    oneToOneRelations?: typeormModel.ManyToOneRelation[],
    compilerOptions?: unknown,
}) {
    const doc = options.documentName;
    const table = options.tableName;
    const manyToOne = options.manyToOneRelations ?? [];
    const oneToMany = options.oneToManyRelations ?? [];
    const oneToOne = options.oneToOneRelations ?? [];
    const hasRelations = manyToOne.length > 0 || oneToMany.length > 0 || oneToOne.length > 0;

    const typeormImports = ["Entity", "Column", "PrimaryGeneratedColumn"];
    const hasUniqueIndexes = options.uniqueIndexes && options.uniqueIndexes.length > 0;
    const hasIndexDecorator = options.columns.some(c => c.isIndex && !c.isNested);

    if (hasUniqueIndexes)        typeormImports.push("Unique");
    if (hasIndexDecorator)       typeormImports.push("Index");
    if (hasRelations)            typeormImports.push("Relation", "JoinColumn");
    if (manyToOne.length > 0)   typeormImports.push("ManyToOne");
    if (oneToMany.length > 0)   typeormImports.push("OneToMany");
    if (oneToOne.length > 0)    typeormImports.push("OneToOne");


    // cross-entity imports (deduplicated)
    const entityImports = [
        ...manyToOne.map(r => `import { ${r.targetEntity}, ${r.targetType} } from "${r.importPath}";`),
        ...oneToMany.map(r => `import { ${r.targetEntity}, ${r.targetType} } from "${r.importPath}";`),
        ...oneToOne.map(r => `import { ${r.targetEntity}, ${r.targetType} } from "${r.importPath}";`),
    ].filter((v, i, a) => a.indexOf(v) === i);

    const uniqueIndexDecorators = options.uniqueIndexes?.map((cols) => {
        // a constraint name is unique per schema in PostgreSQL, not per table
        const indexName = `unique_${table}_${cols.join("_")}`;
        const colList = cols.map(c => `'${c}'`).join(", ");
        return `@Unique('${indexName}', [${colList}])`;
    }) ?? [];

    // a named schema replaces the connection default, so the table keeps its own name
    const tableDecorator = options.schema
        ? `@Entity({ schema: vexDbSchemas.${options.schema}, name: "${table}" })`
        : `@Entity("${table}")`;

    const classDecorators = [
        tableDecorator,
        ...uniqueIndexDecorators,
    ].join("\n");

    // enum types are defined in the _types file and re-exported; collect import names
    const enumImports = options.columns
        .filter(col => col.enumValues)
        .map(col => col.tsType.replace(/\[\]$/, ""))
        .filter((v, i, a) => a.indexOf(v) === i);

    const columnDecorators = options.columns.map(col => {
        const decorators: string[] = [];
        if (col.isPrimary) {
            decorators.push(`    @PrimaryGeneratedColumn("${col.dbType=='uuid' ? "uuid" : "increment"}")`);
            decorators.push(`    ${col.name}!: ${col.tsType};`);
        } 
        else {
            if (col.isIndex && !col.isNested) decorators.push("    @Index()");
            decorators.push(`    @Column(${buildColumnArgs(col)})`);
            decorators.push(`    ${col.name}${col.nullable ? "?" : "!"}: ${col.tsType};`);
        }
        return decorators.join("\n");
    }).join("\n\n");

    const oneToOneDecorators = oneToOne.map(r => {
        const decorator = r.inversePropertyName
            ? `    @OneToOne(() => ${r.targetEntity}, ${utils.common.camelCase(r.targetEntity)} => ${utils.common.camelCase(r.targetEntity)}.${r.inversePropertyName})`
            : `    @OneToOne(() => ${r.targetEntity})`;
        const lines = [decorator];
        if (r.joinColumnName) lines.push(`    @JoinColumn({ name: "${r.joinColumnName}" })`);
        lines.push(`    ${r.propertyName}?: Relation<${r.targetType}>;`);
        return lines.join("\n");
    }).join("\n\n");

    const manyToOneDecorators = manyToOne.map(r => {
        return [
            `    @ManyToOne(() => ${r.targetEntity})`,
            `    @JoinColumn({ name: "${r.joinColumnName}" })`,
            `    ${r.propertyName}?: Relation<${r.targetType}>;`,
        ].join("\n");
    }).join("\n\n");

    const oneToManyDecorators = oneToMany.map(r => {
        return [
            `    @OneToMany(() => ${r.targetEntity}, ${utils.common.camelCase(r.targetEntity)} => ${utils.common.camelCase(r.targetEntity)}.${r.inversePropertyName})`,
            `    ${r.propertyName}?: Relation<${r.targetType}[]>;`,
        ].join("\n");
    }).join("\n\n");

    const relationBlock = [oneToOneDecorators, manyToOneDecorators, oneToManyDecorators].filter(Boolean).join("\n\n");

    const typeImports = [doc, ...enumImports].join(", ");

    return `{{headerComment}}
import { ${typeormImports.join(", ")} } from "typeorm";
import { ${typeImports} } from "./../_types/${doc}.gen";
${options.schema ? 'import { vexDbSchemas } from "./../_types/SchemaName.gen";\n' : ""}${entityImports.length ? entityImports.join("\n") + "\n" : ""}
export * from "./../_types/${doc}.gen";

${classDecorators}
export class ${doc}Entity implements Partial<${doc}> {
${columnDecorators}${relationBlock ? "\n\n" + relationBlock : ""}
}
`;
}

