import crypto from "crypto";
import * as types from "~/types/types";

function pascalCase(str: string): string {
    return str.replace(/(^\w|_\w)/g, (match) => match.replace(/_/, "").toUpperCase());
}

function camelCase(str: string): string {
    return str.replace(/(^\w|_\w)/g, (match) => match.replace(/_/, "").toLowerCase());
}

export function shortHash(input: string): string {
    return crypto.createHash("sha256").update(input).digest("hex").slice(0, 6);
}

function isStringEnumArray(values: unknown): values is string[] {
    return Array.isArray(values) && values.length > 0 && values.every(v => typeof v === "string");
}

function getPropEnumValues(prop: types.jsonSchemaPropsItem | undefined): string[] | undefined {
    if (!prop) return undefined;
    if (isStringEnumArray(prop.enum)) return prop.enum;
    if (prop.type === "array") {
        const items = prop.items as types.jsonSchemaPropsItem | undefined;
        if (items && isStringEnumArray(items.enum)) return items.enum;
    }
    return undefined;
}

export function resolveDefaultEnumName(
    documentName: string,
    fieldName: string,
    prop: types.jsonSchemaPropsItem,
): string {
    const items = prop.type === "array" ? (prop.items as types.jsonSchemaPropsItem | undefined) : undefined;
    const custom = prop["x-enumName"] ?? items?.["x-enumName"];
    if (typeof custom === "string" && custom.trim().length > 0) {
        return custom.trim();
    }
    return `${pascalCase(documentName)}${pascalCase(fieldName)}Enum`;
}

/**
 * Resolves unique enum names across all schemas.
 * Uses `x-enumName` when provided, otherwise `${DocumentName}${PascalField}Enum`.
 * When names still collide (e.g. duplicate custom `x-enumName`), every colliding entry
 * receives a deterministic sha256 suffix so output stays order-independent and stable.
 */
export function resolveEnumNameMap(allSchemas: types.jsonSchema[]): Map<string, string> {
    const rawEntries: Array<{ key: string; name: string }> = [];
    const nameCounts = new Map<string, number>();

    for (const schema of allSchemas) {
        const docName = schema["x-documentConfig"].documentName;
        const props = schema.properties ?? {};
        for (const fieldName of Object.keys(props)) {
            const prop = props[fieldName];
            if (!getPropEnumValues(prop)) continue;
            const name = resolveDefaultEnumName(docName, fieldName, prop);
            const key = `${docName}.${fieldName}`;
            rawEntries.push({ key, name });
            nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
        }
    }

    const resolved = new Map<string, string>();
    for (const entry of rawEntries) {
        const finalName = (nameCounts.get(entry.name) ?? 0) > 1
            ? `${entry.name}_${shortHash(entry.key)}`
            : entry.name;
        resolved.set(entry.key, finalName);
    }
    return resolved;
}

export interface ResolvedRelation {
    side: "local" | "inverse";
    sourceDoc: string;
    targetDoc: string;
    joinColumnName: string;
    propertyName: string;
    inversePropertyName: string;
    relationType: types.DbRelationType;
}

export interface DocumentRelations {
    local: ResolvedRelation[];
    inverse: ResolvedRelation[];
}

/**
 * Resolves deterministic, collision-free relation property names for every schema.
 *
 * Rules:
 * - Single FK and not self-FK: `camelCase(targetDoc)` (owning) / `camelCase(sourceDoc)` (inverse).
 * - Multi-FK to the same target or self-FK: `${joinColumnName}_${camelCase(targetDoc)}` (owning)
 *   and `${camelCase(sourceDoc)}_${joinColumnName}` (inverse).
 * - Any remaining collision on a document: append deterministic short hash suffix.
 */
export function resolveRelationsMap(allSchemas: types.jsonSchema[]): Map<string, DocumentRelations> {
    const result = new Map<string, DocumentRelations>();
    for (const schema of allSchemas) {
        const docName = schema["x-documentConfig"].documentName;
        result.set(docName, { local: [], inverse: [] });
    }

    // Count local FKs per (sourceDoc, targetDoc) pair to detect multi-FK collisions.
    const pairCounts = new Map<string, number>();
    const rawFks: Array<{
        sourceDoc: string;
        targetDoc: string;
        joinColumnName: string;
        relationType: types.DbRelationType;
    }> = [];

    for (const schema of allSchemas) {
        const sourceDoc = schema["x-documentConfig"].documentName;
        const props = schema.properties ?? {};
        for (const joinColumnName of Object.keys(props)) {
            const fk = props[joinColumnName]["x-foreignKey"];
            if (!fk) continue;
            const targetDoc = fk.schemaName;
            const pairKey = `${sourceDoc}->${targetDoc}`;
            pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
            rawFks.push({ sourceDoc, targetDoc, joinColumnName, relationType: fk.relationType });
        }
    }

    // First pass: assign base names for local (owning) and inverse relations.
    const localsByDoc = new Map<string, ResolvedRelation[]>();
    const inversesByDoc = new Map<string, ResolvedRelation[]>();

    for (const fk of rawFks) {
        const isSelf = fk.sourceDoc === fk.targetDoc;
        const isMulti = (pairCounts.get(`${fk.sourceDoc}->${fk.targetDoc}`) ?? 0) > 1;
        const needsDisambiguation = isSelf || isMulti;

        const localName = needsDisambiguation
            ? `${fk.joinColumnName}_${camelCase(fk.targetDoc)}`
            : camelCase(fk.targetDoc);
        const inverseName = needsDisambiguation
            ? `${camelCase(fk.sourceDoc)}_${fk.joinColumnName}`
            : camelCase(fk.sourceDoc);

        const inverseRelationType = fk.relationType === types.DbRelationType.ManyToOne
            ? types.DbRelationType.OneToMany
            : types.DbRelationType.OneToOne;

        const localRel: ResolvedRelation = {
            side: "local",
            sourceDoc: fk.sourceDoc,
            targetDoc: fk.targetDoc,
            joinColumnName: fk.joinColumnName,
            propertyName: localName,
            inversePropertyName: inverseName,
            relationType: fk.relationType,
        };
        const inverseRel: ResolvedRelation = {
            side: "inverse",
            sourceDoc: fk.sourceDoc,
            targetDoc: fk.targetDoc,
            joinColumnName: fk.joinColumnName,
            propertyName: inverseName,
            inversePropertyName: localName,
            relationType: inverseRelationType,
        };

        if (!localsByDoc.has(fk.sourceDoc)) localsByDoc.set(fk.sourceDoc, []);
        localsByDoc.get(fk.sourceDoc)!.push(localRel);

        if (!inversesByDoc.has(fk.targetDoc)) inversesByDoc.set(fk.targetDoc, []);
        inversesByDoc.get(fk.targetDoc)!.push(inverseRel);

        // Keep direct cross-links to apply post-dedup names back to inversePropertyName.
        (localRel as ResolvedRelation & { _partner?: ResolvedRelation })._partner = inverseRel;
        (inverseRel as ResolvedRelation & { _partner?: ResolvedRelation })._partner = localRel;
    }

    // Second pass: hash any remaining collisions within the same document across local + inverse.
    const allDocs = new Set([...result.keys(), ...localsByDoc.keys(), ...inversesByDoc.keys()]);
    for (const docName of allDocs) {
        const locals = localsByDoc.get(docName) ?? [];
        const inverses = inversesByDoc.get(docName) ?? [];
        const combined = [...locals, ...inverses];

        const nameCounts = new Map<string, number>();
        for (const rel of combined) {
            nameCounts.set(rel.propertyName, (nameCounts.get(rel.propertyName) ?? 0) + 1);
        }

        for (const rel of combined) {
            if ((nameCounts.get(rel.propertyName) ?? 0) > 1) {
                const hashKey = `${rel.sourceDoc}.${rel.joinColumnName}:${rel.side}`;
                rel.propertyName = `${rel.propertyName}_${shortHash(hashKey)}`;
            }
        }
    }

    // Third pass: sync partner's inversePropertyName to the final deduplicated propertyName.
    for (const docName of allDocs) {
        const locals = localsByDoc.get(docName) ?? [];
        const inverses = inversesByDoc.get(docName) ?? [];
        for (const rel of [...locals, ...inverses]) {
            const partner = (rel as ResolvedRelation & { _partner?: ResolvedRelation })._partner;
            if (partner) {
                partner.inversePropertyName = rel.propertyName;
            }
        }
        // Strip internal reference before storing.
        for (const rel of [...locals, ...inverses]) {
            delete (rel as ResolvedRelation & { _partner?: ResolvedRelation })._partner;
        }
        result.set(docName, { local: locals, inverse: inverses });
    }

    return result;
}

export default {
    shortHash,
    resolveDefaultEnumName,
    resolveEnumNameMap,
    resolveRelationsMap,
};
