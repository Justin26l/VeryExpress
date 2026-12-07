import utils from "~/utils";
import log from "~/utils/logger";
import * as types from "~/types/types";
import { authRealm } from "~/utils/generator";

/**
 * Generates `_types/AuthRealm.gen.ts` — the realm this build declares.
 *
 * The middleware and the service templates are static copies and cannot read `vex.config.json`, so
 * the value travels as a generated constant. The file exists in every project: `undefined` is the
 * "no token boundary" case, and the templates that import it stay unconditional.
 */
export function authRealmTemplate(realm: string | undefined): string {
    const literal = realm === undefined ? "undefined" : JSON.stringify(realm);
    return `// {{headerComment}}
/**
 * Realm this build declares. \`undefined\` turns the token boundary off: no token carries a \`realm\`
 * claim and no request is rejected for one.
 */
export const authRealm: string | undefined = ${literal};

/**
 * Whether a token's \`realm\` claim belongs to this build. A build without a realm accepts every
 * token whose signature checks out; a missing claim fails a build that declares one.
 */
export function tokenRealmMatches(claim: unknown): boolean {
    return authRealm === undefined || claim === authRealm;
}
`;
}

export async function compile(options: {
    compilerOptions: types.compilerOptions;
    typeDir: string;
}): Promise<void> {
    const realm = authRealm(options.compilerOptions);

    log.process("Types : AuthRealm");
    utils.common.writeFile(
        "AuthRealm",
        `${options.typeDir}/AuthRealm.gen.ts`,
        authRealmTemplate(realm),
    );
}

export default { compile, authRealmTemplate };
