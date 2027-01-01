import * as jsonToTypescript from "json-schema-to-typescript";
import log from "../../utils/logger";
import utils from "~/utils";
import * as types from "~/types/types";
import { collectRequestManagedFields } from "~/preprocess/auditFields";
import { resolveEnumNameMap, resolveRelationsMap } from "~/utils/naming";

const JSON_TO_TS_OPTIONS: Partial<jsonToTypescript.Options> = {
    $refOptions: {},
    additionalProperties: false, // TODO: default to empty schema (as per spec) instead
    bannerComment: "",
    declareExternallyReferenced: true,
    enableConstEnums: true,
    format: true,
    ignoreMinAndMaxItems: true,
    strictIndexSignatures: false,
    style: {
        bracketSpacing: false,
        printWidth: 120,
        semi: true,
        singleQuote: false,
        tabWidth: 4,
        trailingComma: "none",
        useTabs: false,
    },
    unreachableDefinitions: false,
    unknownAny: true,
};

export async function compile(
    jsonSchema: types.jsonSchema, 
    outputPath: string,
    compilerOptions?: types.compilerOptions,
    allSchemas?: types.jsonSchema[],
): Promise<void> {
    const title = String(outputPath.split("/").pop()?.split(".")[0]);
    log.process(`Type : ${title} > ${outputPath}`);

    // fields the server owns — the request body type omits them
    const requestManagedFields = collectRequestManagedFields(
        jsonSchema,
        compilerOptions?.app?.allowApiCreateUpdate_id ?? false,
    );

    const content = await jsonToTypescript
        .compile(jsonSchema as jsonToTypescript.JSONSchema, title, JSON_TO_TS_OPTIONS)
        .then(interfaceString => applyFkToInterface(interfaceString, jsonSchema, allSchemas))
        .then(interfaceString => appendPayloadType(interfaceString, jsonSchema, requestManagedFields))
        .then(interfaceString => appendEnumDeclarations(interfaceString, jsonSchema, allSchemas));

    utils.common.writeFile(title, outputPath, "// {{headerComment}}\n" + content);
    return;
}

/**
 * Emit the request-body interface for a document.
 *
 * `Payload{Doc}` is what the controllers accept on POST / PUT / PATCH. Framework-managed fields
 * (reserved `default` keywords, and the primary key unless the app allows clients to set it) are
 * omitted, so the generated OpenAPI request schema does not advertise fields the server strips
 * or overwrites — while the response type keeps them, since clients must still read them.
 *
 * Emitted as a standalone `export interface` rather than `Omit<T, K>` so tsoa generates a clean
 * `Payload{Doc}` OpenAPI schema instead of `Pick_T.Exclude_keyofT.a-or-b__`.
 */
async function appendPayloadType(
    interfaceString: string,
    jsonSchema: types.jsonSchema,
    requestManagedFields: string[],
): Promise<string> {
    if (requestManagedFields.length === 0) return interfaceString;

    const interfaceName = interfaceString.match(/export interface (\w+)/)?.[1];
    if (!interfaceName) return interfaceString;

    const omittedSet = new Set(requestManagedFields);
    const filteredProps: Record<string, types.jsonSchemaPropsItem> = {};
    for (const [key, value] of Object.entries(jsonSchema.properties ?? {})) {
        if (!omittedSet.has(key)) filteredProps[key] = value;
    }

    const payloadSchema: Record<string, unknown> = {
        ...jsonSchema,
        title: undefined,
        properties: filteredProps,
        required: Array.isArray(jsonSchema.required)
            ? jsonSchema.required.filter((field) => !omittedSet.has(field))
            : undefined,
    };

    const payloadInterface = await jsonToTypescript.compile(
        payloadSchema as jsonToTypescript.JSONSchema,
        `Payload${interfaceName}`,
        JSON_TO_TS_OPTIONS,
    );

    return interfaceString.replace(/\s+$/, "") + "\n\n" +
        `/** Request body for create / put / patch — server-managed fields are not accepted from the client */\n` +
        payloadInterface.trim() + "\n";
}

function applyFkToInterface(
    interfaceString: string,
    jsonSchema: types.jsonSchema,
    allSchemas?: types.jsonSchema[],
): string {
    const currentDocumentName = jsonSchema["x-documentConfig"]?.documentName;
    const relationsMap = resolveRelationsMap(allSchemas ?? [jsonSchema]);
    const docRelations = relationsMap.get(currentDocumentName);

    const reverseFkProps: types.fkProps[] = (docRelations?.inverse ?? []).map((rel) => ({
        propName: rel.propertyName,
        interfaceName: utils.common.pascalCase(rel.sourceDoc),
        inversePropertyName: rel.inversePropertyName,
        relationType: rel.relationType,
        imports: [],
    }));

    const directFkProps: types.fkProps[] = (docRelations?.local ?? []).map((rel) => ({
        propName: rel.propertyName,
        interfaceName: utils.common.pascalCase(rel.targetDoc),
        inversePropertyName: rel.inversePropertyName,
        relationType: rel.relationType,
        imports: [],
    }));

    const joinWhitelist = jsonSchema["x-documentConfig"]?.restApi?.joinWhitelist as string[] | undefined;
    const allFkProps = [...reverseFkProps, ...directFkProps];
    const apiFkProps = !joinWhitelist ? allFkProps : allFkProps.filter((fkProp) => joinWhitelist.includes(fkProp.propName));

    const titleMatch = interfaceString.match(/export interface (\w+)/);
    if (!titleMatch) return interfaceString;
    const title = titleMatch[1];

    let updatedInterface = interfaceString;

    // Build a relations block with named Omit type aliases instead of inline Omit<>[].
    // tsoa can parse named `type Foo = Omit<Bar, 'k'>`, but NOT `Omit<Bar, 'k'>[]` inline.
    // We emit a type alias per FK prop so tsoa sees a clean type reference:
    //   type TaskWithApiRelationsWoClient = Omit<TaskWithApiRelations, 'client'>;
    const buildRelationsBlock = (props: typeof allFkProps, typeSuffix: string): string => {
        const woTypes = new Map<string, string>();

        const propsLines = props.map((fkProp) => {
            const interfaceName = fkProp.interfaceName + typeSuffix;
            const isArray = fkProp.relationType === types.DbRelationType.OneToMany ? "[]" : "";
            const backRefName = fkProp.inversePropertyName ?? utils.common.camelCase(currentDocumentName);
            const woTypeName = `${interfaceName}Wo${utils.common.pascalCase(backRefName)}`;

            if (!fkProp.imports.includes(interfaceName)) fkProp.imports.push(interfaceName);

            if (!woTypes.has(woTypeName)) {
                woTypes.set(woTypeName, `type ${woTypeName} = Omit<${interfaceName}, '${backRefName}'>;`);
            }

            return `    ${fkProp.propName}?: ${woTypeName}${isArray};`;
        }).join("\n");

        const interfaceSuffix = typeSuffix.startsWith("With") ? typeSuffix.slice(4) : typeSuffix;
        const woBlock = Array.from(woTypes.values()).join("\n\n");

        return `${woBlock ? woBlock + "\n\n" : ""}` +
            `export interface ${title}${interfaceSuffix} {\n${propsLines}\n}\n\n` +
            `export type ${title}${typeSuffix} = ${title} & ${title}${interfaceSuffix};`;
    };

    const relationsBlock =
        `\n/** Full DB relations — internal use only, no whitelist restriction */\n` +
        buildRelationsBlock(allFkProps, "WithRelations") + "\n\n" +
        `/** API relations — restricted by restApi.joinWhitelist */\n` +
        buildRelationsBlock(apiFkProps, "WithApiRelations") + "\n";

    allFkProps.forEach((fkProp) => {
        updatedInterface = prependImports(updatedInterface, fkProp.imports, fkProp.interfaceName);
    });
    
    updatedInterface = updatedInterface.replace(/\s+$/, "") + "\n" + relationsBlock;

    return updatedInterface;
}

function appendEnumDeclarations(
    interfaceString: string,
    jsonSchema: types.jsonSchema,
    allSchemas?: types.jsonSchema[],
): string {
    let updatedInterface = interfaceString;
    const documentName = jsonSchema["x-documentConfig"].documentName;
    const enumNameMap = resolveEnumNameMap(allSchemas ?? [jsonSchema]);

    for (const key of Object.keys(jsonSchema.properties ?? {})) {
        const prop = jsonSchema.properties[key];
        const items = prop.type === "array" ? (prop.items as types.jsonSchemaPropsItem | undefined) : undefined;
        const isScalarEnum = Array.isArray(prop.enum) && prop.enum.length > 0 && prop.enum.every(v => typeof v === "string");
        const isArrayEnum = !isScalarEnum && Array.isArray(items?.enum) && items.enum.length > 0 && items.enum.every(v => typeof v === "string");
        if (!isScalarEnum && !isArrayEnum) continue;

        const enumValues: string[] = isScalarEnum ? prop.enum : items!.enum;
        const enumName = enumNameMap.get(`${documentName}.${key}`)!;
        const enumBody = enumValues.map((v: string) => `    ${v} = "${v}"`).join(",\n");
        const enumDeclaration = `export enum ${enumName} {\n${enumBody}\n}`;

        const escapedUnion = enumValues.map((v: string) => `"${v}"`).join(" | ").replace(/[|"]/g, "\\$&");
        const pattern = isArrayEnum
            ? new RegExp(`(\\s+${key}\\??: )(?:\\(${escapedUnion}\\)|${escapedUnion})\\[\\];`, "g")
            : new RegExp(`(\\s+${key}\\??: )${escapedUnion};`, "g");
        updatedInterface = updatedInterface.replace(pattern, isArrayEnum ? `$1${enumName}[];` : `$1${enumName};`);

        if (!updatedInterface.includes(`export enum ${enumName}`)) {
            updatedInterface = updatedInterface.replace(/\s+$/, "") + "\n\n" + enumDeclaration + "\n";
        }
    }

    return updatedInterface;
}

function prependImports(interfaceString: string, imports: string[], importFile: string): string {
    const importLine = `import { ${imports.join(", ")} } from "./${importFile}.gen";`;
    if (interfaceString.includes(importLine)) {
        return interfaceString;
    }
    const exportIndex = interfaceString.indexOf("export interface");
    if (exportIndex < 0) {
        return interfaceString;
    }
    return interfaceString.slice(0, exportIndex) + importLine + "\n" + interfaceString.slice(exportIndex);
}
