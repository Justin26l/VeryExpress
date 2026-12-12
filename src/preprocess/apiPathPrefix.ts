import * as types from "../types/types";
import log from "../utils/logger";

/**
 * Project-level prefix in front of every generated document route.
 *
 * tsoa builds `fullPath` as `basePath + controllerPath + methodPath`, and `basePath` is one value
 * per run, so several vex projects served by one process can only be told apart by the controller
 * route. See docs/plan/api-path-prefix.md.
 */

/** A prefix may name a version and a module, no more. */
const MAX_PREFIX_SEGMENTS = 2;

/** Lowercase only: generated routes are lowercase, and a route segment is not a DB identifier. */
const SEGMENT = /^[a-z][a-z0-9_-]*$/;

/** Generated routes already sit under the configured `basePath`, so this segment would nest. */
const RESERVED_SEGMENT = "api";

export function isApiPathPrefixMode(value: unknown): value is types.ApiPathPrefixMode {
    return types.apiPathPrefixModes.includes(value as types.ApiPathPrefixMode);
}

export function describeApiPathPrefixModes(): string {
    return types.apiPathPrefixModes.map((mode) => JSON.stringify(mode)).join(", ");
}

function routeOf(prefix: string | undefined, documentName: string): string {
    const name = documentName.toLowerCase();
    return prefix ? `${prefix}/${name}` : name;
}

/** `controllers.generator` emits no controller without a method, so no route exists to prefix. */
function hasController(doc: { schema: types.jsonSchema }): boolean {
    return (doc.schema["x-documentConfig"]?.restApi?.methods?.length ?? 0) > 0;
}

function checkPathPrefix(prefix: unknown, doc: { path: string; schema: types.jsonSchema }): string | undefined {
    const documentName = doc.schema["x-documentConfig"]?.documentName ?? doc.path;
    const segments = typeof prefix === "string" ? prefix.split("/") : [];

    const valid = typeof prefix === "string"
        && segments.length <= MAX_PREFIX_SEGMENTS
        && segments.every((segment) => SEGMENT.test(segment));

    if (!valid) {
        log.error(
            `Json Schema Formatting: "${doc.path}" document "${documentName}" declares `
            + `x-documentConfig.restApi.pathPrefix ${JSON.stringify(prefix)}, which is not one or two `
            + `lowercase path segments matching ${SEGMENT}.`,
        );
        return undefined;
    }

    const reserved = segments.find((segment) => segment === RESERVED_SEGMENT);
    if (reserved) {
        log.error(
            `Json Schema Formatting: "${doc.path}" document "${documentName}" declares `
            + `x-documentConfig.restApi.pathPrefix ${JSON.stringify(prefix)}, which uses `
            + `"${RESERVED_SEGMENT}" as a segment. Generated routes already sit under the configured `
            + `basePath, so the segment would nest.`,
        );
        return undefined;
    }

    return prefix as string;
}

function checkSchemaPrefix(schema: unknown, doc: { path: string; schema: types.jsonSchema }): string | undefined {
    const documentName = doc.schema["x-documentConfig"]?.documentName ?? doc.path;

    if (typeof schema !== "string" || !SEGMENT.test(schema)) {
        log.error(
            `Json Schema Formatting: "${doc.path}" document "${documentName}" declares schema `
            + `${JSON.stringify(schema)}, which is a legal PostgreSQL schema but not a legal API path `
            + `segment (required shape: ${SEGMENT}). Rename the schema, or set app.apiPathPrefix to "none".`,
        );
        return undefined;
    }

    return schema;
}

/**
 * Resolve every generated controller route: `<prefix>/<documentName.toLowerCase()>`, or the bare
 * lowercase document name when the mode gives no prefix.
 *
 * @returns documentName → route, for the documents that generate a controller
 */
export function resolveApiRoutes(
    documents: { path: string; schema: types.jsonSchema }[],
    compilerOptions: types.compilerOptions,
): Map<string, string> {
    const mode = compilerOptions.app?.apiPathPrefix ?? "none";

    if (!isApiPathPrefixMode(mode)) {
        log.error(`vex.config app.apiPathPrefix must be ${describeApiPathPrefixModes()}, got ${JSON.stringify(mode)}.`);
        return new Map();
    }

    const withController = documents.filter(hasController);

    if (mode === "schema" && compilerOptions.dbType !== "sql") {
        log.warn(
            `vex.config app.apiPathPrefix is "schema", but dbType is ${JSON.stringify(compilerOptions.dbType ?? "unset")} — `
            + `only the SQL target has schemas, so every controller route stays flat.`,
        );
    }

    if (mode !== "custom") {
        const declaring = withController
            .filter((doc) => doc.schema["x-documentConfig"]?.restApi?.pathPrefix !== undefined)
            .map((doc) => doc.schema["x-documentConfig"]?.documentName ?? doc.path);

        if (declaring.length > 0) {
            log.warn(
                `Json Schema Formatting: x-documentConfig.restApi.pathPrefix is ignored because `
                + `app.apiPathPrefix is ${JSON.stringify(mode)}. Declared by: ${declaring.join(", ")}.`,
            );
        }
    }

    const routes = new Map<string, string>();

    for (const doc of withController) {
        const config = doc.schema["x-documentConfig"];
        const documentName = config?.documentName ?? doc.path;

        let prefix: string | undefined;
        if (mode === "custom" && config?.restApi?.pathPrefix !== undefined) {
            prefix = checkPathPrefix(config.restApi.pathPrefix, doc);
        }
        else if (mode === "schema") {
            const schema = config?.schema;
            // `public` is the absence of a schema, not a namespace. Mongo has no schema to read.
            if (schema !== undefined && schema !== "public" && compilerOptions.dbType === "sql") {
                prefix = checkSchemaPrefix(schema, doc);
            }
        }

        routes.set(documentName, routeOf(prefix, documentName));
    }

    const firstByName = new Map<string, string>();
    for (const [documentName, route] of routes) {
        const owner = firstByName.get(route);
        if (owner !== undefined) {
            log.error(
                `Json Schema Formatting: documents "${owner}" and "${documentName}" both generate the `
                + `route "${route}". Rename one document, or give one a distinct pathPrefix.`,
            );
            return new Map();
        }
        firstByName.set(route, documentName);
    }

    return routes;
}

export default { resolveApiRoutes, isApiPathPrefixMode };
