export interface tokenResponse {
    accessToken: string;
    accessTokenIndex: string;
    refreshToken: string;
    refreshTokenIndex: string
}

export interface refreshTokenResponse {
    accessToken: string;
    accessTokenIndex: string;
}

export interface registerResponse {
    message: string
}

export interface localLoginResponse {
    url: string;
}

/**
 * `POST /auth/firebase` — the answer to a Firebase sign-in.
 * `isNewUser` is true only when this call created the `User` row; a user linked by a verified email address is false.
 */
export interface firebaseLoginResponse {
    accessToken: string;
    accessTokenIndex: string;
    refreshToken: string;
    refreshTokenIndex: string;
    isNewUser: boolean;
}

/** Row counts removed alongside the tombstone, so the caller can log and retry. */
export interface deleteAccountCounts {
    authProfiles: number;
    userRoles: number;
    sessions: number;
    /** Tenant mappings removed (tenant isolation only). */
    userTenants?: number;
}

/** Result of a self-service account deletion. */
export interface deleteAccountResponse {
    userId: string;
    /**
     * When the tombstone was written (the row's `updatedAt`).
     *
     * The empty string means this call wrote no marker: the account was already tombstoned and the
     * call only finished the cleanup a previous one left behind.
     */
    tombstonedAt: string;
    deleted: deleteAccountCounts;
    /** Rows removed from `auth.deleteAccount.deleteTables`, keyed by document name and summed across tenants. */
    related?: Record<string, number>;
}

/** Result of `POST /auth/quit-tenant`. The account and the rest of its tenants are untouched. */
export interface quitTenantResponse {
    /** The tenant that was left. */
    tenantId: string;
    /** Mappings removed. Always 1 — a missing mapping answers 404. */
    removed: number;
}