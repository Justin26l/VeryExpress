import * as types from "../../types/types";
import utils from "~/utils";

export type TsoaFieldDef = {
    name: string;
    tsType: string;
    required: boolean;
};

/**
 * Where the generated controller imports infrastructure from.
 *
 * A standalone project points at its own sibling directories. A dependent project points at the
 * host project's files, computed per output file so no tsconfig path alias is needed.
 */
export interface ControllerImports {
    vexTypes: string;
    vexDb: string;
    authentication: string;
    joinWhitelist: string;
    tenantScope: string;
    rbac: string;
}

const localImports: ControllerImports = {
    vexTypes: "../_types/vex",
    vexDb: "../_services/VexDb.gen",
    authentication: "../_middlewares/Authentication.gen",
    joinWhitelist: "../_middlewares/JoinWhitelistMiddleware.gen",
    tenantScope: "../_middlewares/TenantScope.gen",
    rbac: "../_middlewares/RoleBaseAccessControl.gen",
};

export default function controllerTemplate(templateOptions: {
    modelPath: string;
    typePath: string;
    documentName: string;
    /** resolved `@Route` path — `<prefix>/<document>` or the bare document name */
    routePath: string;
    fields: TsoaFieldDef[];
    idType: string;
    restApiMethods: string[];
    restApiNoRelations?: boolean;
    restApiJoinWhitelist?: boolean;
    compilerOptions: types.compilerOptions;
    /** fields the server owns — the request body type omits them */
    requestManagedFields?: string[];
    /** override when the project reuses another project's infrastructure */
    imports?: Partial<ControllerImports>;
}): string {
    const { documentName, routePath, idType, restApiMethods, restApiNoRelations, restApiJoinWhitelist, compilerOptions, modelPath, typePath, requestManagedFields = [] } = templateOptions;
    const imports: ControllerImports = { ...localImports, ...templateOptions.imports };
    const useRBAC = utils.generator.isRbacEnabled(compilerOptions);
    const useAuth = utils.generator.isTokenVerificationEnabled(compilerOptions);
    const useTenant = utils.generator.tenantUsesClaim(compilerOptions);
    const cleanId = compilerOptions.app.allowApiCreateUpdate_id
        ? ""
        : "if ((body as any)._id) delete (body as any)._id;";

    // Request body type. When the schema declares server-managed fields (reserved `default`
    // keywords, primary key), the interface generator emits `Payload{Doc}` without them, so the
    // OpenAPI request schema stops advertising fields the server strips or overwrites.
    const requestBodyType = requestManagedFields.length > 0 ? `Payload${documentName}` : documentName;

    // ── tsoa decorator imports ──────────────────────────────────────────────────
    const decoratorNames: string[] = [];
    decoratorNames.push("Route", "Tags", "Body", "Path", "Query", "SuccessResponse");
    if (useRBAC || restApiJoinWhitelist || useTenant) decoratorNames.push("Middlewares");
    if (useAuth) decoratorNames.push("Security");
    if (restApiMethods.includes("get"))                                decoratorNames.push("Get");
    if (restApiMethods.includes("post") || restApiMethods.includes("getList")) decoratorNames.push("Post");
    if (restApiMethods.includes("put"))                                decoratorNames.push("Put");
    if (restApiMethods.includes("patch"))                              decoratorNames.push("Patch");
    if (restApiMethods.includes("delete"))                             decoratorNames.push("Delete");

    const optionalImports = [
        useRBAC ? `import RoleBaseAccessControl from "${imports.rbac}";` : "",
        useAuth ? `import Authentication from "${imports.authentication}";` : "",
        useTenant ? `import TenantScope from "${imports.tenantScope}";` : "",
        restApiJoinWhitelist ? `import JoinWhitelistMiddleware from "${imports.joinWhitelist}";` : "",
    ].filter(Boolean).join("\n");

    // ── Class decorators ────────────────────────────────────────────────────────
    const classDecoratorLines: string[] = [];
    classDecoratorLines.push(`@Route("${routePath}")`);
    classDecoratorLines.push(`@Tags("${documentName}")`);
    if (useRBAC) classDecoratorLines.push(`@Middlewares(RoleBaseAccessControl.middleware("${documentName}"))`);
    if (useAuth) {
        // Tenant runs after authentication: the token it verifies is established there.
        classDecoratorLines.push(useTenant
            ? "@Middlewares(Authentication.middleware, TenantScope.middleware)"
            : "@Middlewares(Authentication.middleware)");
        // One security requirement object holds BOTH schemes, which OpenAPI reads as
        // AND: every listed scheme must be satisfied. Two separate `@Security(...)`
        // decorators instead document them as alternatives (OR), which contradicted
        // the middleware — it rejects a request carrying only one of the headers.
        classDecoratorLines.push("@Security({ BearerAuth: [], AuthIndex: [] })");
    }
    const classDecorators = classDecoratorLines.length > 0 ? classDecoratorLines.join("\n") + "\n" : "";

    // ── id parameter ────────────────────────────────────────────────────────────
    const idParam = idType === "string" ? "@Path() id: string" : "@Path() id: number";

    // ── Vex type imports per route ──────────────────────────────────────────────
    const alwaysVexImports = ["VexRepository", "VexResponse", "VexResErr", "VexResOk", "Filter", "FieldFilter"];
    const routeVexImports: Record<string, string[]> = {
        getList: ["VexPagination", "PaginatedResult"],
        get: [],
        post: [],
        put: [],
        patch: [],
        delete: [],
    };
    const enabledVexImports = [...alwaysVexImports];
    for (const method of restApiMethods) {
        const add = routeVexImports[method];
        if (add) enabledVexImports.push(...add);
    }
    const vexImports = [...new Set(enabledVexImports)].join(", ");

    // ── Route method builder ────────────────────────────────────────────────────
    function buildMethod(
        enabled: boolean,
        decorators: string[],
        signature: string,
        body: string
    ): string {
        if (!enabled) return `// ${decorators[0].replace(/^@/, "")} disabled`;
        return `${decorators.join("\n    ")}\n    ${signature} {\n        ${body}\n    }`;
    }

    const joinWhitelistDecorator = restApiJoinWhitelist
        ? `@Middlewares(JoinWhitelistMiddleware.middleware("${documentName}"))`
        : null;

    const getListRoute = buildMethod(
        restApiMethods.includes("getList"),
        [
            "@Post(\"/search\")",
            `@SuccessResponse(200, "Success")`,
            ...(joinWhitelistDecorator ? [joinWhitelistDecorator] : []),
        ],
        `public async getList${documentName}(@Body() body: { filter: Filter${documentName}, join?: string[], select?: string[], pagination?: VexPagination }): Promise<VexResponse<PaginatedResult<${documentName}${restApiNoRelations ? '' : 'WithApiRelations'}>>>`,
        `if (body.pagination) {
            const data = await this.repo.find(body.filter as Filter<${documentName}>, body.join, body.select, body.pagination);
            const total = await this.repo.count(body.filter as Filter<${documentName}>);
            throw new VexResOk(200, { 
                result: { 
                    data, 
                    total, 
                    page: body.pagination.page || 1, 
                    perPage: body.pagination.perPage || 20 
                } 
            });
        }
        else {
            const result = await this.repo.find(body.filter as Filter<${documentName}>, body.join, body.select);
            throw new VexResOk(200, { 
                result: { 
                    data: result 
                } 
            });
        };`
    );

    const getRoute = buildMethod(
        restApiMethods.includes("get"),
        [
            "@Get(\"{id}\")",
            `@SuccessResponse(200, "Success")`,
            ...(joinWhitelistDecorator ? [joinWhitelistDecorator] : []),
        ],
        `public async get${documentName}(${idParam}, @Query() join?: string[], @Query() select?: string[]): Promise<VexResponse<${documentName}${restApiNoRelations ? '' : 'WithApiRelations'}>>`,
        `const result = await this.repo.findOne({ _id: id }, join, select);
        if (!result) throw new VexResErr(404);
        throw new VexResOk(200, { result });`
    );

    const postRoute = buildMethod(
        restApiMethods.includes("post"),
        ["@Post()", `@SuccessResponse(201, "Created")`],
        `public async create${documentName}(@Body() body: ${requestBodyType}): Promise<VexResponse<${documentName}>>`,
        `${cleanId}
        const result = await this.repo.create(body);
        if (!result) throw new VexResErr(400);
        this.setStatus(201);
        throw new VexResOk(201, { result });`
    );

    const putRoute = buildMethod(
        restApiMethods.includes("put"),
        ["@Put(\"{id}\")", `@SuccessResponse(200, "Success")`],
        `public async replace${documentName}(${idParam}, @Body() body: ${requestBodyType}): Promise<VexResponse<${documentName}>>`,
        `${cleanId}
        const result = await this.repo.replace(id, body);
        if (!result) throw new VexResErr(404);
        throw new VexResOk(200, { result });`
    );

    const patchRoute = buildMethod(
        restApiMethods.includes("patch"),
        ["@Patch(\"{id}\")", `@SuccessResponse(200, "Success")`],
        `public async update${documentName}(${idParam}, @Body() body: Partial<${requestBodyType}>): Promise<VexResponse<${documentName}>>`,
        `${cleanId}
        const result = await this.repo.update(id, body);
        if (!result) throw new VexResErr(404);
        throw new VexResOk(200, { result });`
    );

    const deleteRoute = buildMethod(
        restApiMethods.includes("delete"),
        ["@Delete(\"{id}\")", `@SuccessResponse(204, "No Content")`],
        `public async delete${documentName}(${idParam}): Promise<VexResponse<void>>`,
        `const existing = await this.repo.findOne({ _id: id });
        if (!existing) throw new VexResErr(404);
        await this.repo.delete(id);
        throw new VexResOk(204);`
    );

    const source = `{{headerComment}}
import { ${decoratorNames.join(", ")} } from "tsoa";
import * as controllerFactory from "./_ControllerFactory.gen";
import { ${vexImports} } from "${imports.vexTypes}";
import VexDb from "${imports.vexDb}";

${optionalImports}

import { ${documentName}Entity } from "${modelPath}";
import { ${documentName}, ${documentName}WithApiRelations${requestManagedFields.length > 0 ? `, ${requestBodyType}` : ""} } from "${typePath}";

// extra type defined due to tsoa cannot capture runtime generic types,
// this will make OAS have complete input parameters & correct validation
export type Filter${documentName} = { [K in keyof ${documentName}]?: FieldFilter<${documentName}[K]> } & Filter<${documentName}>;

${classDecorators}export class ${documentName}Controller extends controllerFactory._ControllerFactory {
    private get repo(): VexRepository<${documentName}> {
        return VexDb.getRepository(${documentName}Entity);
    }

    ${getListRoute}

    ${getRoute}

    ${postRoute}

    ${putRoute}

    ${patchRoute}

    ${deleteRoute}
}
`;

    return utils.template.format(source);
}
