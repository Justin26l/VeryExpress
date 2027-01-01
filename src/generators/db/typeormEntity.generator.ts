import utils from "../../utils";
import log from "../../utils/logger";
import typeormEntityTemplate from "./typeormEntity.template";
import * as types from "../../types/types";
import * as typeormModel from "../../types/typeormModel";
import { isVexDefaultKeyword } from "../../preprocess/auditFields";
import { resolveEnumNameMap, resolveRelationsMap, ResolvedRelation } from "../../utils/naming";

function isEnum(props: types.jsonSchemaPropsItem): boolean {
    return props.enum !== undefined && Array.isArray(props.enum) && props.enum.length > 0 && props.enum.every(v => typeof v === "string");
}

function getArrayItemEnum(prop: types.jsonSchemaPropsItem): string[] | undefined {
    if (prop.type !== "array") return undefined;
    const items = prop.items as types.jsonSchemaPropsItem | undefined;
    if (items && Array.isArray(items.enum) && items.enum.length > 0 && items.enum.every(v => typeof v === "string")) {
        return items.enum;
    }
    return undefined;
}

function jsonTypeToTs(prop: types.jsonSchemaPropsItem): string {
    switch (prop.type) {
    case "integer":
    case "number":  return "number";
    case "boolean": return "boolean";
    case "object":  return "Record<string, unknown>";
    case "array": {
        const itemType = (prop.items as types.jsonSchemaPropsItem | undefined)?.type;
        switch (itemType) {
        case "integer":
        case "number":  return "number[]";
        case "boolean": return "boolean[]";
        default:        return "string[]";
        }
    }
    default:        return "string";
    }
}

// ─── DB type resolution ───────────────────────────────────────────────────────

/** x-format values that map directly to a PostgreSQL column type */
const X_FORMAT_DB_TYPE: Record<string, string> = {
    Primary:       "uuid",
    PrimaryUUID:   "uuid",
    UUID:          "uuid",
    ObjectId:      "varchar",   // MongoDB ObjectId stored as varchar(24)
    UnixTimestamp: "bigint",    // epoch seconds — needs bigint transformer
    Timestamp:     "timestamptz", // ISO-8601 datetime — needs timestamp transformer
    Binary:        "bytea",     // base64 string in the API — needs base64 transformer
};

/** JSON Schema `format` hints that map to PostgreSQL column types */
const JSON_FORMAT_DB_TYPE: Record<string, string> = {
    "date":      "date",
    "date-time": "timestamp",
    "time":      "time",
    "email":     "varchar",    // varchar(254) per RFC 5321
    "uri":       "text",
    "uuid":      "uuid",
};

function resolveStringDbType(prop: types.jsonSchemaPropsItem): string {
    if (prop.format && JSON_FORMAT_DB_TYPE[prop.format]) return JSON_FORMAT_DB_TYPE[prop.format];
    return prop.maxLength ? "varchar" : "text";
}

function resolveDbType(prop: types.jsonSchemaPropsItem): string {
    if (isEnum(prop) || getArrayItemEnum(prop)) return "enum";
    const xFormat = prop["x-format"];
    if (xFormat && X_FORMAT_DB_TYPE[xFormat]) return X_FORMAT_DB_TYPE[xFormat];
    switch (prop.type) {
    case "string":  return resolveStringDbType(prop);
    case "integer": return "int";
    case "number":
    case "float":   return prop.precision ? "decimal" : "double precision";
    case "boolean": return "boolean";
    case "array":   return "text";      // isArray flag will set array:true on the column
    case "object":  return "jsonb";
    default:        return "varchar";
    }
}

/** varchar/char only — returns undefined for all other types */
function resolveColumnLength(prop: types.jsonSchemaPropsItem, dbType: string): number | undefined {
    if (!["varchar", "char"].includes(dbType)) return undefined;
    if (prop.maxLength)                         return prop.maxLength;
    if (prop.format === "email")                return 254;    // RFC 5321
    if (prop["x-format"] === types.xFormatType.ObjectId)        return 24;     // MongoDB ObjectId hex length
    return undefined;
}

// ─── Per-column builder ───────────────────────────────────────────────────────

const NUMERIC_DB_TYPES = new Set(["int", "double precision", "decimal", "bigint"]);

function isNumericDbType(dbType: string): boolean {
    return NUMERIC_DB_TYPES.has(dbType);
}

function mapPropToColumnDef(
    key: string,
    prop: types.jsonSchemaPropsItem,
    requiredFields: string[],
    singleFieldUniques: Set<string>,
    enumName?: string,
): typeormModel.ColumnDef {
    const isPrimary = prop["x-format"] === types.xFormatType.Primary || prop["x-format"] === types.xFormatType.PrimaryUUID;
    const isenum = isEnum(prop);
    const arrayItemEnum = getArrayItemEnum(prop);
    const resolvedEnumValues = isenum ? prop.enum : arrayItemEnum;
    const resolvedEnumName = resolvedEnumValues ? (enumName ?? utils.common.pascalCase(key) + "Enum") : undefined;
    const nullable = !requiredFields.includes(key) && !isPrimary;
    const dbType = resolveDbType(prop);

    const isNumeric = isNumericDbType(dbType);

    return {
        name: key,
        tsType: isPrimary ? "string" : isenum ? resolvedEnumName! : arrayItemEnum ? `${resolvedEnumName!}[]` : jsonTypeToTs(prop),
        dbType,
        isPrimary,
        isGenerated: isPrimary || Boolean(prop["x-format"] && [types.xFormatType.UUID, types.xFormatType.UnixTimestamp].includes(prop["x-format"] as types.xFormatType)),
        isIndex: prop.index === true,
        isUnique: singleFieldUniques.has(key),
        isNested: prop.type === "object" || prop.type === "array",
        isArray: prop.type === "array",
        needsBigintTransformer: dbType === "bigint",
        needsTimestampTransformer: dbType === "timestamptz",
        needsBase64Transformer: dbType === "bytea",
        unsigned: isNumeric && prop.minimum !== undefined && prop.minimum >= 0 ? true : undefined,
        nullable,
        comment: prop.description,
        length: resolveColumnLength(prop, dbType),
        precision: prop.precision,
        scale: prop.scale,
        enumValues: resolvedEnumValues,
        enumName: resolvedEnumName,
        // a reserved keyword is a write-time rule, never a SQL default — the adapter owns the value
        defaultValue:   isVexDefaultKeyword(prop.default) ? undefined : prop.default,
    };
}

function buildLocalRelations(
    resolvedLocals: ResolvedRelation[],
    documentName: string,
    schemaByName: Map<string, string | undefined>,
): typeormModel.ManyToOneRelation[] {
    const localSchema = schemaByName.get(documentName);
    return resolvedLocals.map(rel => {
        // PostgreSQL foreign keys work across schemas, but the generated DDL and the
        // migration story assume one schema per relation — report it instead of hiding it
        if ((schemaByName.get(rel.targetDoc) ?? "public") !== (localSchema ?? "public")) {
            log.warn(
                `SQL target: ${documentName}.${rel.joinColumnName} references "${rel.targetDoc}" in another PostgreSQL schema `
                + `("${localSchema ?? "public"}" -> "${schemaByName.get(rel.targetDoc) ?? "public"}") — cross-schema foreign keys are not supported.`
            );
        }
        return {
            propertyName: rel.propertyName,
            targetType: rel.targetDoc,
            targetEntity: `${rel.targetDoc}Entity`,
            importPath: `./${rel.targetDoc}Model.gen`,
            joinColumnName: rel.joinColumnName,
            relationType: rel.relationType,
        };
    });
}

function buildForeignRelations(
    resolvedInverses: ResolvedRelation[],
): typeormModel.OneToManyRelation[] {
    return resolvedInverses.map(rel => ({
        propertyName: rel.propertyName,
        targetType: rel.sourceDoc,
        targetEntity: `${rel.sourceDoc}Entity`,
        importPath: `./${rel.sourceDoc}Model.gen`,
        inversePropertyName: rel.inversePropertyName,
        relationType: rel.relationType,
    }));
}

export async function compile(options: {
    jsonSchema: types.jsonSchema,
    outDir: string,
    compilerOptions: types.compilerOptions,
    allSchemas: types.jsonSchema[],
}): Promise<void> {
    const schema = options.jsonSchema as types.jsonSchema;
    const documentName = schema["x-documentConfig"].documentName;
    const tableName = documentName.toLowerCase();
    const declaredSchema = schema["x-documentConfig"].schema;
    const schemaByName = new Map(
        options.allSchemas.map(other => [other["x-documentConfig"].documentName, other["x-documentConfig"].schema]),
    );
    const uniqueIndexes = schema["x-documentConfig"].uniqueIndex || [];
    const requiredFields: string[] = Array.isArray(schema.required) ? schema.required : [];

    log.process(`TypeORM Entity : ${documentName}`);

    const enumNameMap = resolveEnumNameMap(options.allSchemas);
    const relationsMap = resolveRelationsMap(options.allSchemas);
    const docRelations = relationsMap.get(documentName) ?? { local: [], inverse: [] };

    const props = schema.properties || {};
    const singleFieldUniques = new Set(
        uniqueIndexes.filter(idx => idx.length === 1).map(idx => idx[0])
    );
    const columns: typeormModel.ColumnDef[] = Object.keys(props).map(key =>
        mapPropToColumnDef(key, props[key], requiredFields, singleFieldUniques, enumNameMap.get(`${documentName}.${key}`))
    );

    if (!columns.find(c => c.isPrimary)) {
        columns.unshift({ name: "_id", tsType: "string", dbType: "uuid", isPrimary: true, isGenerated: true, nullable: false, isIndex: false, isNested: false, isArray: false });
    }   

    const localRelations = buildLocalRelations(docRelations.local, documentName, schemaByName);
    const foreignRelations = buildForeignRelations(docRelations.inverse);
    const manyToOneRelations = localRelations.filter(r => r.relationType === "many-to-one");
    const oneToManyRelations = foreignRelations.filter(r => r.relationType === "one-to-many");
    const oneToOneRelations = [
        ...localRelations.filter(r => r.relationType === 'one-to-one'),
        ...foreignRelations
            .filter(r => r.relationType === 'one-to-one')
            .map(r => ({
                propertyName: r.propertyName,
                targetEntity: r.targetEntity,
                targetType: r.targetType,
                importPath: r.importPath,
                inversePropertyName: r.inversePropertyName,
                relationType: r.relationType,
            } satisfies typeormModel.ManyToOneRelation))
    ];

    const outPath = `${options.outDir}/${documentName}Model.gen.ts`;
    utils.common.writeFile("TypeORM Entity",
        outPath,
        typeormEntityTemplate({
            documentName,
            tableName,
            schema: declaredSchema,
            uniqueIndexes,
            columns,
            oneToOneRelations,
            manyToOneRelations,
            oneToManyRelations,
            compilerOptions: options.compilerOptions,
        })
    );
}

export default { compile };
