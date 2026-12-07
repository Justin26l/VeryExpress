import utils from "~/utils";
import * as utilsGenerator from "~/utils/generator";
import log from "~/utils/logger";
import * as types from "~/types/types";
import { findUserIdIdentity, collectVexFields } from "~/preprocess/auditFields";
import { findSoftDeleteField } from "~/preprocess/softDelete";
import { isolationRulesOf } from "~/preprocess/isolation";
import { collectDeleteTablePlans, DeleteTablePlan } from "~/preprocess/deleteAccount";

/**
 * Generates AccountDeletionService.gen.ts — the identity-domain half of account deletion.
 *
 * It is a service rather than a controller method because identity erasure belongs at the end of a
 * flow the app itself drives (business rows → storage objects → identity). Same process, so the
 * reusable unit is an importable service, not an HTTP hop.
 *
 * The tombstone payload is derived from the project's own User schema: fields that are absent are
 * never emitted, so a project that renamed or dropped `locale` still gets a service that compiles.
 *
 * Deletion is account-level in every tenant mode: the row is tombstoned and every mapping is removed.
 * `deleteTables` rows are cleaned once per tenant the account belonged to, because the repository
 * ANDs the request tenant into every filter.
 *
 * See docs/features/accountDeletion.md.
 */

/** Field → tombstone value, for the standard User fields the account must shed. */
interface redaction {
    field: string;
    value: string;
    /** why this field is wiped — emitted as a comment so the generated code stays auditable */
    reason: string;
}

/**
 * Redaction payload for the fields this spec treats as personal data.
 *
 * `email` becomes NULL rather than "": User declares a unique index on it, so a second deletion
 * would collide on the empty string. Postgres allows unlimited NULLs in a unique index, and the
 * unique index is still enforced for live accounts.
 */
function buildRedactions(schema: types.jsonSchema, markerField: string): redaction[] {
    const props = schema.properties ?? {};
    const identity = findUserIdIdentity([{ path: "User.json", schema }]);
    const auditFields = new Set(collectVexFields(schema).map(f => f.field));

    const candidates: { field: string, value: string, reason: string }[] = [
        { field: "name", value: '"Deleted user"', reason: "required column — placeholder, not null" },
        { field: "email", value: "null", reason: "unique-indexed; must be NULL, never \"\"" },
        { field: "locale", value: "null", reason: "personal data" },
        { field: "profileErrors", value: "null", reason: "may quote provider error text" },
        { field: "active", value: "false", reason: "deactivated account" },
    ];

    return candidates.filter(candidate => {
        if (candidate.field === markerField) return false;
        if (!props[candidate.field]) return false;
        if (auditFields.has(candidate.field)) return false;
        if (identity && identity.field === candidate.field) return false;

        return true;
    });
}

/** The `null` literal needs a cast because the generated field is typed non-nullable. */
function renderValue(prop: types.jsonSchemaPropsItem, value: string): string {
    if (value !== "null") return value;
    return `null as unknown as ${prop.type === "string" ? "string" : "never"}`;
}

/**
 * Split the declared cleanup tables by whether the repository scopes them to a tenant.
 *
 * A `user.tenantId` rule is ANDed into every filter the repository builds, so those documents need
 * one pass per tenant; the rest are reachable from a single pass. The split happens here — from the
 * schemas — so the generated code has two straight-line passes instead of a runtime guess.
 */
function splitByTenantScope(plans: DeleteTablePlan[]): { tenantScoped: DeleteTablePlan[], unscoped: DeleteTablePlan[] } {
    const tenantScoped: DeleteTablePlan[] = [];
    const unscoped: DeleteTablePlan[] = [];

    for (const plan of plans) {
        const scoped = isolationRulesOf(plan.schema["x-documentConfig"])
            .some(rule => rule.source === "user.tenantId");
        (scoped ? tenantScoped : unscoped).push(plan);
    }

    return { tenantScoped, unscoped };
}

/** Generated repo getter + import statements for one declared cleanup table. */
function renderRelatedRepo(plan: DeleteTablePlan): { imports: string, getters: string } {
    const camel = utils.common.camelCase(plan.documentName);

    return {
        imports: `\nimport { ${plan.documentName}Entity, ${plan.documentName} } from "../../_models/${plan.documentName}Model.gen";`,
        getters: `\n    private get ${camel}Repo(): VexRepository<${plan.documentName}> { return VexDb.getRepository(${plan.documentName}Entity); }`,
    };
}

/** Generated statements that remove one table's rows of `userId` and record the count. */
function renderRelatedCleanup(plan: DeleteTablePlan): string {
    const documentName = plan.documentName;
    const repoName = `${utils.common.camelCase(documentName)}Repo`;
    const filterType = `Filter<${documentName}>`;
    const userField = JSON.stringify(plan.userField);

    return plan.softDeleteField
        ? `
        {
            const rows = await this.${repoName}.find({ ${userField}: userId } as unknown as ${filterType});
            for (const row of rows) await this.${repoName}.softDelete(row._id);
            removed[${JSON.stringify(documentName)}] = rows.length;
        }`
        : `
        {
            const filter = { ${userField}: userId } as unknown as ${filterType};
            removed[${JSON.stringify(documentName)}] = await this.${repoName}.count(filter);
            await this.${repoName}.deleteWhere(filter);
        }`;
}

export async function compile(options: {
    documents: { path: string, schema: types.jsonSchema }[];
    serviceDir: string;
    compilerOptions: types.compilerOptions;
}): Promise<void> {
    if (!utilsGenerator.isAccountDeletionEnabled(options.compilerOptions)) return;

    const identity = findUserIdIdentity(options.documents);
    if (!identity) {
        log.warn("AccountDeletionService skipped — no document tags x-vexData \"userId\".");
        return;
    }

    const userDoc = options.documents.find(
        doc => doc.schema["x-documentConfig"]?.documentName === identity.documentName
    );
    if (!userDoc) {
        log.warn(`AccountDeletionService skipped — identity document "${identity.documentName}" not found.`);
        return;
    }

    const marker = findSoftDeleteField(userDoc.schema);
    if (!marker) {
        // deletion without a tombstone would break every required FK pointing at the row
        log.error(
            `Account deletion is enabled but "${identity.documentName}" declares no ` +
            `x-vexData "softDelete" field. Account deletion depends on the tombstone: business rows ` +
            `hold required foreign keys to this row, so it cannot be hard-deleted. ` +
            `Tag a boolean field with "x-vexData": "softDelete" or set auth.deleteAccount to false.`
        );
        return;
    }

    log.process("Account Deletion Service");

    const useRBAC = utilsGenerator.isRbacEnabled(options.compilerOptions);
    const tenantEnabled = utilsGenerator.isTenantEnabled(options.compilerOptions);

    const plans = collectDeleteTablePlans(options.documents, options.compilerOptions);
    const { tenantScoped, unscoped } = splitByTenantScope(plans);

    const docName = identity.documentName;
    const redactions = buildRedactions(userDoc.schema, marker.field)
        .map(r => {
            const prop = (userDoc.schema.properties ?? {})[r.field];
            return `        // ${r.reason}\n        ${r.field}: ${renderValue(prop, r.value)},`;
        })
        .join("\n");

    const rbacImport = useRBAC
        ? `\nimport { ${docName}RoleEntity, ${docName}Role } from "../../_models/${docName}RoleModel.gen";`
        : "";
    const rbacRepo = useRBAC
        ? `\n    private get userRoleRepo(): VexRepository<${docName}Role> { return VexDb.getRepository(${docName}RoleEntity); }`
        : "";
    const authProfilesImport = `\nimport { ${docName}AuthProfilesEntity, ${docName}AuthProfiles } from "../../_models/${docName}AuthProfilesModel.gen";`;
    const authProfilesRepo = `\n    private get userAuthProfilesRepo(): VexRepository<${docName}AuthProfiles> { return VexDb.getRepository(${docName}AuthProfilesEntity); }`;

    const tenantImport = tenantEnabled ? `\nimport TenantService from "../TenantService.gen";` : "";
    const tenantRepo = tenantEnabled ? `\n    private tenantService = new TenantService();` : "";

    const repos = plans.map(renderRelatedRepo);
    const relatedImport = repos.map(repo => repo.imports).join("");
    const relatedRepos = repos.map(repo => repo.getters).join("");

    // The tenant pass needs the mappings, so they are read before anything removes them.
    const perTenantCleanup = tenantEnabled && tenantScoped.length > 0;
    const tenantIdsRead = perTenantCleanup
        ? `
        // read before the mappings are removed: they are the only way to enumerate the tenants
        const tenantIds = await this.tenantIdsOf(userId);`
        : "";
    const tenantMappingRemoval = tenantEnabled
        ? `\n        const userTenants = await this.tenantService.removeAllUserTenants(userId);`
        : "";

    // With no tenant-scoped table there is nothing to merge, so the pass is called directly.
    const relatedCall = plans.length === 0
        ? "{}"
        : perTenantCleanup
            ? "await this.removeRelated(userId, tenantIds)"
            : "await this.removeUnscopedRows(userId)";
    const deletedExpression = tenantEnabled ? "{ ...credentials, userTenants }" : "credentials";

    const removeRelatedMethod = perTenantCleanup ? `
    /**
     * Remove the caller's rows from the configured deleteTables.
     *
     * Documents that declare a tenant isolation rule are cleaned once per tenant: the repository
     * ANDs the request's tenant into every filter, so a single pass would only reach one of them.
     * \`related\` is the sum across tenants.
     */
    private async removeRelated(userId: string, tenantIds: string[]): Promise<Record<string, number>> {
        const removed: Record<string, number> = ${unscoped.length > 0 ? "await this.removeUnscopedRows(userId)" : "{}"};
        for (const tenantId of tenantIds) {
            const perTenant = await UserContext.run({ tenantId }, () => this.removeTenantRows(userId));
            for (const [documentName, count] of Object.entries(perTenant)) {
                removed[documentName] = (removed[documentName] ?? 0) + count;
            }
        }

        return removed;
    }
` : "";

    const removeUnscopedMethod = unscoped.length === 0 ? "" : `
    /** Tables with no tenant rule — one pass reaches every row of the account. */
    private async removeUnscopedRows(userId: string): Promise<Record<string, number>> {
        const removed: Record<string, number> = {};
${unscoped.map(renderRelatedCleanup).join("")}
        return removed;
    }
`;

    const removeTenantMethod = tenantScoped.length === 0 ? "" : `
    /** Tables with a tenant rule — called once inside a \`UserContext\` pinned to one tenant. */
    private async removeTenantRows(userId: string): Promise<Record<string, number>> {
        const removed: Record<string, number> = {};
${tenantScoped.map(renderRelatedCleanup).join("")}
        return removed;
    }
`;

    const tenantIdsMethod = perTenantCleanup ? `
    /** Every tenant of the account. */
    private async tenantIdsOf(userId: string): Promise<string[]> {
        const rows = await this.tenantService.listUserTenants(userId);

        return rows.map(row => row.tenantId);
    }
` : "";

    const source = `// {{headerComment}}
import { VexRepository, Filter, VexResErr } from "../../_types/vex";
import VexDb from "../VexDb.gen";
import UserContext from "../../_middlewares/UserContext.gen";
import { deleteAccountResponse } from "../../_types/auth.gen";
import { ${docName}Entity, ${docName} } from "../../_models/${docName}Model.gen";
import { SessionEntity, Session } from "../../_models/SessionModel.gen";${authProfilesImport}${rbacImport}${tenantImport}${relatedImport}

/** The soft-delete marker this service tombstones with. */
const softDeleteField = "${marker.field}";
/** The identity field — the tombstone keeps it, so business foreign keys stay resolvable. */
const identityField = "${identity.field}";

/**
 * Fields wiped in the same write as the tombstone.
 *
 * Deliberately NOT a hard delete: business rows hold required foreign keys to this row, so the
 * row must survive for them to stay resolvable. It is redacted instead — see the spec's
 * tombstone decision.
 */
const TOMBSTONE: Partial<${docName}> = {
${redactions}
};

/**
 * Identity-domain account deletion.
 *
 * Ordering matters: credentials are removed BEFORE the tombstone is written. Tombstoning first
 * would leave the OAuth path able to resolve the account through
 * ${docName}AuthProfiles.provider / providerUserId — which is exactly how a deleted user would still be
 * able to log back into their own tombstone. Doing the marker last also means a mid-flight failure
 * leaves a still-live account the caller can simply delete again.
 *
 * Deleting the account is account-level, not per tenant: the tombstone ends it everywhere, each
 * tenant's rows are cleaned, and only then are the mappings removed. A failure between the marker
 * and the mapping removal leaves a tombstoned account with residual rows, which a repeat call
 * still cleans — that is what the \`tombstonedAt\` empty string means.
 */
export default class AccountDeletionService {

    private get userRepo(): VexRepository<${docName}> { return VexDb.getRepository(${docName}Entity); }
    private get sessionRepo(): VexRepository<Session> { return VexDb.getRepository(SessionEntity); }${authProfilesRepo}${rbacRepo}${tenantRepo}${relatedRepos}

    /**
     * Delete the calling account.
     *
     * The identity comes from the verified token only — no id is ever accepted from a path or a
     * body, so one account cannot delete another.
     */
    public async deleteSelf(): Promise<deleteAccountResponse> {
        const userId = UserContext.userId;
        if (!userId) throw new VexResErr(401);

        const existing = await this.userRepo.findOneWithDeleted(
            { [identityField]: userId } as unknown as Filter<${docName}>,
        );
        if (!existing) throw new VexResErr(404);

        // a repeat call must not re-stamp the audit fields, and the credentials are already gone
        const live = (existing as unknown as Record<string, unknown>)[softDeleteField] !== true;

        const credentials = live
            ? await this.removeCredentials(userId)
            : { authProfiles: 0, userRoles: 0, sessions: 0 };${tenantIdsRead}
        const related = ${relatedCall};
        const tombstonedAt = live ? await this.tombstone(userId) : "";${tenantMappingRemoval}

        return {
            userId,
            tombstonedAt,
            deleted: ${deletedExpression},
            related,
        };
    }

    /** Count first, then delete, so the response can report how much was removed. */
    private async removeCredentials(userId: string): Promise<{ authProfiles: number, userRoles: number, sessions: number }> {
        const filter = { userId } as unknown as Filter<Session>;

        const authProfiles = await this.userAuthProfilesRepo.count({ userId } as unknown as Filter<${docName}AuthProfiles>);
        await this.userAuthProfilesRepo.deleteWhere({ userId } as unknown as Filter<${docName}AuthProfiles>);
${useRBAC ? `
        const userRoles = await this.userRoleRepo.count({ userId } as unknown as Filter<${docName}Role>);
        await this.userRoleRepo.deleteWhere({ userId } as unknown as Filter<${docName}Role>);` : ""}
        const sessions = await this.sessionRepo.count(filter);
        await this.sessionRepo.deleteWhere(filter);

        return {
            authProfiles,
            userRoles: ${useRBAC ? "userRoles" : "0"},
            sessions,
        };
    }

    /**
     * Write the marker and the redaction.
     *
     * Returns the row's \`updatedAt\`, i.e. when the marker was written. The empty string the
     * caller reports instead means "this call wrote no marker".
     */
    private async tombstone(userId: string): Promise<string> {
        const tombstoned = await this.userRepo.softDelete(userId, TOMBSTONE)
            .catch(() => {
                throw new VexResErr(500, undefined, "Account tombstone failed");
            });

        return String((tombstoned as unknown as Record<string, unknown>).updatedAt ?? "");
    }
${tenantIdsMethod}${removeRelatedMethod}${removeUnscopedMethod}${removeTenantMethod}}
`;

    const outPath = `${options.serviceDir}/account/AccountDeletionService.gen.ts`;
    utils.common.writeFile("Account Deletion Service", outPath, utils.template.format(source));
}

export default { compile };
