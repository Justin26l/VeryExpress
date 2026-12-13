
import controllerTemplate, { ControllerImports, TsoaFieldDef } from "./controller.template";

import utils from "./../../utils";
import log from "./../../utils/logger";

import * as types from "./../../types/types";
import { collectRequestManagedFields } from "../../preprocess/auditFields";
import { isDependent, importSpecifier, requireHostFile } from "../../preprocess/projectMode";
import { isRbacEnabled, isTokenVerificationEnabled, tenantUsesClaim } from "../../utils/generator";


/**
 * compile jsonschema to tsoa-decorated controller source code
 */
export async function compile(options: {
    jsonSchema: types.jsonSchema,
    controllerOutDir: string,
    modelDir: string,
    compilerOptions: types.compilerOptions,
    allSchemas?: types.jsonSchema[],
    /** resolved `@Route` path for this document; see preprocess/apiPathPrefix.ts */
    apiRoute: string,
}): Promise<void> {
    const schema = options.jsonSchema as types.jsonSchema;
    const schemaConfig = schema["x-documentConfig"];
    const controllerToModelBasePath: string = utils.common.relativePath(options.compilerOptions.sysDir, options.modelDir);
    const controllerToModelPath = `../${controllerToModelBasePath}/${schemaConfig.documentName}Model.gen`;
    const controllerToTypePath = `../_types/${schemaConfig.documentName}.gen`;
    const outPath = `${options.controllerOutDir}/${schemaConfig.documentName}Controller.gen.ts`;

    if (!schemaConfig.restApi.methods || schemaConfig.restApi.methods.length == 0) return;

    log.process(`Controller : ${schemaConfig.documentName}`);

    const idProps = options.jsonSchema.properties["_id"]
    const idXFormat = idProps?.["x-format"] || "";
    const idType = [types.xFormatType.Primary, types.xFormatType.ObjectId].includes(idXFormat as types.xFormatType) ? "string" : idProps?.type;

    const fields: TsoaFieldDef[] = [];
    if (schema.type === "object") {
        for (const [key, prop] of Object.entries(schema.properties ?? {})) {
            fields.push({
                name: key,
                tsType: mapToTsType(prop as types.jsonSchemaPropsItem),
                required: schema.required?.includes(key) ?? false,
            });
        }
    }

    utils.common.writeFile("Controller", outPath, controllerTemplate({
        modelPath: controllerToModelPath,
        typePath: controllerToTypePath,
        documentName: schemaConfig.documentName,
        routePath: options.apiRoute,
        fields,
        idType,
        restApiMethods: schemaConfig.restApi.methods,
        restApiJoinWhitelist: schemaConfig.restApi.joinWhitelist !== undefined,
        restApiNoRelations: Boolean(schemaConfig.restApi.noRelations),
        compilerOptions: options.compilerOptions,
        imports: infrastructureImports(options.compilerOptions, outPath, schemaConfig),
        // server-managed fields: the request body type omits them (see the interface generator)
        requestManagedFields: collectRequestManagedFields(
            schema,
            options.compilerOptions.app?.allowApiCreateUpdate_id ?? false,
        ),
    }));
}

/**
 * Infrastructure import specifiers for one generated controller.
 *
 * In a dependent project they point at the host project. Only the imports the controller
 * actually uses are resolved, so a host without the tenant module is not a problem for a
 * controller that never mounts it.
 */
function infrastructureImports(
    compilerOptions: types.compilerOptions,
    outPath: string,
    schemaConfig: types.documentConfig,
): Partial<ControllerImports> | undefined {
    if (!isDependent(compilerOptions)) return undefined;

    const hostSpecifier = (relative: string): string =>
        importSpecifier(outPath, requireHostFile(compilerOptions, relative));

    const imports: Partial<ControllerImports> = {
        vexTypes: hostSpecifier("src/system/_types/vex/index.ts"),
        vexDb: hostSpecifier("src/system/_services/VexDb.gen.ts"),
    };

    if (isTokenVerificationEnabled(compilerOptions)) {
        imports.authentication = hostSpecifier("src/system/_middlewares/Authentication.gen.ts");
    }
    if (schemaConfig.restApi.joinWhitelist !== undefined) {
        imports.joinWhitelist = hostSpecifier("src/system/_middlewares/JoinWhitelistMiddleware.gen.ts");
    }
    if (tenantUsesClaim(compilerOptions)) {
        imports.tenantScope = hostSpecifier("src/system/_middlewares/TenantScope.gen.ts");
    }
    if (isRbacEnabled(compilerOptions)) {
        imports.rbac = hostSpecifier("src/system/_middlewares/RoleBaseAccessControl.gen.ts");
    }

    return imports;
}

function mapToTsType(prop: types.jsonSchemaPropsItem): string {
    const fmt = prop["x-format"];
    if (fmt === types.xFormatType.ObjectId || fmt === types.xFormatType.Primary) return "string";
    switch (prop.type) {
    case "string":  return "string";
    case "integer":
    case "number":
    case "float":   return "number";
    case "boolean": return "boolean";
    case "array":   return "unknown[]";
    case "object":  return "Record<string, unknown>";
    default:        return "unknown";
    }
}