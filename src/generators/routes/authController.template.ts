import * as types from "../../types/types";
import * as utilsGenerator from "../../utils/generator";

export default function authControllerTemplate(compilerOptions: types.compilerOptions): string {
    const localAuth = compilerOptions.auth.localAuth;
    const useRBAC = utilsGenerator.isRbacEnabled(compilerOptions);
    const deleteAccount = utilsGenerator.isAccountDeletionEnabled(compilerOptions);
    const firebase = utilsGenerator.isFirebaseAuthEnabled(compilerOptions);

    // ── tenant ──────────────────────────────────────────────────────────────────
    // `preSelect`: the app build is bound to one tenant, so registration links the account to
    // the header tenant and every login verifies that link.
    // `option`: login is tenant-agnostic; the client calls `POST /tenant/select` afterwards.
    // `single`: one account belongs to one tenant, so login resolves the membership and mints the
    // claim itself — no select endpoint exists.
    const tenantEnabled = utilsGenerator.isTenantEnabled(compilerOptions);
    const tenantPreSelect = tenantEnabled && utilsGenerator.tenantIsolationMode(compilerOptions) === "preSelect";
    const tenantSingle = utilsGenerator.isTenantSingleMode(compilerOptions);
    const tenantClaimMode = utilsGenerator.tenantUsesClaim(compilerOptions);
    // Quitting a tenant needs a membership row and an account, so the endpoint exists only where
    // `UserTenant` is written. Deletion is account-level and has no such dependency.
    const quitTenant = utilsGenerator.isTenantMembershipEnabled(compilerOptions);

    const tenantServiceImport = tenantEnabled
        ? "\nimport TenantService from \"../_services/TenantService.gen\";"
        : "";
    // `single` reads no header, so registration has no `requestedTenantId` to read either; the
    // quit-tenant route reads `UserContext.tenantId` in every mode.
    const tenantContextImport = (tenantEnabled && localAuth && !tenantSingle) || quitTenant
        ? "\nimport UserContext from \"../_middlewares/UserContext.gen\";"
        : "";
    const tenantIdImport = tenantClaimMode
        ? "\nimport { isTenantId } from \"../_middlewares/TenantScopeContext.gen\";"
        : "";
    const tenantScopeImport = tenantClaimMode && quitTenant
        ? "\nimport TenantScope from \"../_middlewares/TenantScope.gen\";"
        : "";
    const tenantServiceField = tenantEnabled
        ? "\n    private tenantService = new TenantService();\n"
        : "";

    const membershipCheck = (userIdExpression: string): string => tenantPreSelect ? `
        const tenantId = UserContext.requestedTenantId;
        if (!tenantId) throw new VexResErr(400, null, "x-tenant-id header is required");
        const isTenantMember = await this.tenantService.hasUserTenant(${userIdExpression}, tenantId);
        if (!isTenantMember) throw new VexResErr(403, null, "User is not a member of this tenant");` : "";

    // `single` resolves the membership at login: exactly one row becomes the claim, zero rows stay
    // claimless (the app guides the account through creating its tenant), more than one is a data
    // error and `singleUserTenant` rejects it with 409 `tenant_ambiguous`.
    const singleLoginClaim = (userIdExpression: string): string => tenantSingle ? `
        const membershipTenantId = await this.tenantService.singleUserTenant(${userIdExpression});` : "";
    const loginAccessClaimArg = tenantSingle ? ", undefined, membershipTenantId ? { tenantId: membershipTenantId } : undefined" : "";
    const loginRefreshClaimArg = tenantSingle ? ", ...(membershipTenantId ? { tenantId: membershipTenantId } : {})" : "";

    const tokenClaimRefresh = tenantClaimMode ? `
        const claimTenant = payload.tenantId;
        let extraClaims: Record<string, unknown> | undefined;
        if (claimTenant !== undefined) {
            if (!isTenantId(claimTenant)) throw new VexResErr(401, null, "invalid tenant claim");
            const isTenantMember = await this.tenantService.hasUserTenant(userId, claimTenant);
            if (!isTenantMember) throw new VexResErr(401, null, "User is no longer a member of this tenant");
            extraClaims = { tenantId: claimTenant };
        }${tenantSingle ? `
        if (claimTenant === undefined) {
            const membershipTenantId = await this.tenantService.singleUserTenant(userId);
            if (membershipTenantId !== undefined) extraClaims = { tenantId: membershipTenantId };
        }` : ""}` : "";

    // `exchangeToken` and `refreshToken` are emitted for every auth-enabled project, and both resolve
    // the user by id — so `userRepo` cannot be gated on localAuth. A passport-only or Firebase-only app
    // would otherwise generate a controller that calls a getter it never declares, which does not
    // compile. The other two are used only by `register`, which is local-auth-only.
    const userImports = "import { UserEntity, User } from \"../_models/UserModel.gen\";";
    const localAuthImports = localAuth
        ? "import { UserAuthProfilesEntity, UserAuthProfiles } from \"../_models/UserAuthProfilesModel.gen\";"
        : "";
    const RbacImports = useRBAC
        ? "import { UserRoleEntity, UserRole } from \"../_models/UserRoleModel.gen\";\nimport { RoleEnum } from \"../_types/UserRole.gen\";"
        : "";
    const userRoleRepo = useRBAC
        ? "\n    private get userRoleRepo(): VexRepository<UserRole> { return VexDb.getRepository(UserRoleEntity); }"
        : "";

    const userRepo = `
    private get userRepo(): VexRepository<User> { return VexDb.getRepository(UserEntity); }`;
    const localAuthRepos = localAuth ? `${userRepo}
    private get userAuthProfilesRepo(): VexRepository<UserAuthProfiles> { return VexDb.getRepository(UserAuthProfilesEntity); }${userRoleRepo}` : userRepo;

    // ── account deletion ────────────────────────────────────────────────────────
    // Gated on auth being enabled, which isAccountDeletionEnabled already guarantees, so the
    // imports it needs (Authentication, UserContext, the service) are safe to emit here.
    const authMiddlewareImport = deleteAccount || quitTenant
        ? "\nimport Authentication from \"../_middlewares/Authentication.gen\";"
        : "";
    const deleteAccountImport = deleteAccount
        ? "\nimport AccountDeletionService from \"../_services/account/AccountDeletionService.gen\";"
        : "";
    const securedMiddlewares = deleteAccount || quitTenant ? ", Middlewares, Security" : "";
    const deleteAccountService = deleteAccount
        ? "\n    private accountDeletionService = new AccountDeletionService();\n"
        : "";

    // Deletion is account-level: it works without a tenant context and cleans every tenant, so the
    // route carries no `TenantScope.middleware`.
    const deleteAccountRoute = deleteAccount ? `
    @Post("delete-account")
    @SuccessResponse(200, "OK")
    @Middlewares(Authentication.middleware)
    @Security({ BearerAuth: [], AuthIndex: [] })
    async deleteAccount(): Promise<VexResponse<deleteAccountResponse>> {
        const result = await this.accountDeletionService.deleteSelf();
        throw new VexResOk(200, { result });
    }
` : "";

    // Leaving one tenant is its own action: it removes one mapping and touches nothing else. The
    // tenant comes from the request context — the header in `preSelect`, the claim in the others.
    const quitTenantRoute = quitTenant ? `
    @Post("quit-tenant")
    @SuccessResponse(200, "OK")
    @Middlewares(Authentication.middleware${tenantClaimMode ? ", TenantScope.middleware" : ""})
    @Security({ BearerAuth: [], AuthIndex: [] })
    async quitTenant(): Promise<VexResponse<quitTenantResponse>> {
        const tenantId = UserContext.tenantId;
        if (!tenantId) throw new VexResErr(400, null, "tenant not resolved");
        const userId = UserContext.userId;
        if (!userId) throw new VexResErr(401);

        const removed = await this.tenantService.removeUserTenant(userId, tenantId);
        if (!removed) throw new VexResErr(404, null, "User is not a member of this tenant");

        throw new VexResOk(200, { result: { tenantId, removed: 1 } });
    }
` : "";

    // ── Firebase sign-in ────────────────────────────────────────────────────────
    // The one endpoint that accepts a non-vex credential. The identity it stores is the *upstream*
    // IdP's, so a Google sign-in here and a Google sign-in through passport resolve to one row — see
    // docs/plan/spec-firebase-auth.md.
    //
    // The service owns its own repositories, so this route needs no repo getter: it works in a project
    // with localAuth off.
    const firebaseImports = firebase
        ? "\nimport FirebaseAuthService from \"../_services/auth/FirebaseAuthService.gen\";"
        : "";
    const firebaseService = firebase
        ? "\n    private firebaseAuthService = new FirebaseAuthService();\n"
        : "";
    const firebaseRoute = firebase ? `
    @Post("firebase")
    @SuccessResponse(200, "OK")
    async firebaseLogin(
        @Body() body: { idToken: string }
    ): Promise<VexResponse<firebaseLoginResponse>> {
        const { user, isNewUser } = await this.firebaseAuthService.authenticate(body.idToken);
${membershipCheck("this.JWTService.userIdOf(user) ?? String(user._id)")}${singleLoginClaim("this.JWTService.userIdOf(user) ?? String(user._id)")}
        const accessToken = await this.JWTService.generateAccessToken(user${loginAccessClaimArg});
        const refreshToken = this.JWTService.generateRefreshToken({ userId: this.JWTService.userIdOf(user)${loginRefreshClaimArg} });

        throw new VexResOk(200, { result: {
            accessToken: accessToken.token,
            accessTokenIndex: accessToken.clientIndex,
            refreshToken: refreshToken.token,
            refreshTokenIndex: refreshToken.clientIndex,
            isNewUser,
        }});
    }
` : "";

    // OAuth
    const oauthProviders: string[] = utilsGenerator.OAuthProviders(compilerOptions);
    const OAuthNote = oauthProviders.length > 0 ? "    // OAuth flows (Google, GitHub, etc.) are handled by AuthRouter — see /auth/<provider>": ""

    // `single` takes no tenant from the request: the account's tenant comes from membership, so
    // registration cannot pick one. The app links the account after it creates the tenant.
    const registerTenantLink = tenantEnabled && !tenantSingle ? `
        const requestedTenantId = UserContext.requestedTenantId;${tenantPreSelect ? `
        if (!requestedTenantId) throw new VexResErr(400, null, "x-tenant-id header is required");` : ""}
        if (requestedTenantId) {
            await this.tenantService.linkUserTenant(String(user._id), requestedTenantId)
                .catch( async e => {
                    await this.userRepo.delete(user._id);
                    await this.userAuthProfilesRepo.deleteWhere({ userId: user._id });${useRBAC ? `
                    await this.userRoleRepo.deleteWhere({ userId: user._id });` : ""}
                    throw new VexResErr(500, null, "Tenant link creation failed.");
                });
        }` : "";

    return `{{headerComment}}
import { Route, Tags, Post, Body, Query, SuccessResponse${securedMiddlewares} } from "tsoa";
import * as controllerFactory from "./_ControllerFactory.gen";
import JWTService from "../_services/auth/JWTService.gen";
import VexDb from "../_services/VexDb.gen";
import { SessionEntity, Session } from "../_models/SessionModel.gen";
import { VexRepository, VexResponse, VexResErr, VexResOk, Filter } from "../_types/vex";
import { vexUserIdField } from "../_middlewares/VexFieldRegistry.gen";
import { tokenRealmMatches } from "../_types/AuthRealm.gen";
import { tokenResponse, refreshTokenResponse${localAuth ? ', registerResponse, localLoginResponse' : '' }${deleteAccount ? ', deleteAccountResponse' : ''}${quitTenant ? ', quitTenantResponse' : ''}${firebase ? ', firebaseLoginResponse' : ''} } from "../_types/auth.gen";

import utils from "../_utils";
${userImports}
${localAuthImports}
${RbacImports}${authMiddlewareImport}${deleteAccountImport}${firebaseImports}${tenantServiceImport}${tenantContextImport}${tenantIdImport}${tenantScopeImport}

@Route("auth")
@Tags("Auth")
export class AuthController extends controllerFactory._ControllerFactory {
    private JWTService = new JWTService();
    private get sessionRepo(): VexRepository<Session> { return VexDb.getRepository(SessionEntity); }
${localAuthRepos}${deleteAccountService}${firebaseService}${tenantServiceField}
${OAuthNote}

${deleteAccountRoute}${quitTenantRoute}${firebaseRoute}
    @Post("token")
    @SuccessResponse(200, "OK")
    async exchangeToken(
        @Query() code: string
    ): Promise<VexResponse<tokenResponse>> {
        
        const session = await this.sessionRepo.findOneWhere({ sessionCode: code });
        if (!session) {
            throw new VexResErr(404, null, "invalid code");
        }
        if (session.expired < Date.now()) {
            await this.sessionRepo.deleteWhere({ sessionCode: code });
            throw new VexResErr(401, null, "code expired");
        }
        
        const user = await this.userRepo.findOne({ _id: session.userId }${useRBAC ? ', ["userRole"]' : ''});
        if (!user) throw new VexResErr(404, null, "Invalid User Id");
${membershipCheck("this.JWTService.userIdOf(user) ?? String(user._id)")}${singleLoginClaim("this.JWTService.userIdOf(user) ?? String(user._id)")}
        const accessToken = await this.JWTService.generateAccessToken(user${loginAccessClaimArg});
        const refreshToken = this.JWTService.generateRefreshToken({ userId: this.JWTService.userIdOf(user)${loginRefreshClaimArg} });
        
        throw new VexResOk(200, { result: {
            accessToken: accessToken.token,
            accessTokenIndex: accessToken.clientIndex,
            refreshToken: refreshToken.token,
            refreshTokenIndex: refreshToken.clientIndex,
        }});
    }

    @Post("refresh")
    @SuccessResponse(200, "OK")
    async refreshToken(
        @Body() body: {
            refreshToken: string; 
            refreshTokenIndex: string;
        }
    ): Promise<VexResponse<refreshTokenResponse>> {
        const payload = this.JWTService.verifyToken(body.refreshToken, body.refreshTokenIndex);
        
        // Refresh runs outside Authentication.middleware, so the realm boundary is checked here.
        if (!tokenRealmMatches(payload.realm)) throw new VexResErr(401, null, "Token realm does not match this app");

        // userId is the schema-declared identity; _id keeps refresh tokens issued before it working
        const userId = payload.userId ?? payload._id;
        if (!userId) throw new VexResErr(401, null, "Invalid refresh token");
        const identity = { [vexUserIdField]: userId } as unknown as Filter;

        const user = await this.userRepo.findOne(identity${useRBAC ? ', ["userRole"]' : ''});
        if (!user) throw new VexResErr(404, null, "Invalid User Id");
${membershipCheck("userId")}${tokenClaimRefresh}
        const accessToken = await this.JWTService.generateAccessToken(user${tenantClaimMode ? ", undefined, extraClaims" : ""});
        throw new VexResOk(200, { result: {
            accessToken: accessToken.token,
            accessTokenIndex: accessToken.clientIndex,
        }});
    }
${localAuth ? `
    @Post("register")
    @SuccessResponse(201, "Created")
    async register(
        @Body() body: {
            email: string; 
            password: string;
        }
    ): Promise<VexResponse<registerResponse>> {
        const { email, password } = body;
        const existing = await this.userRepo.findOneWhere({ email });
        if (existing) throw new VexResErr(409, null, "Email already registered.");
        
        const hashedPassword = utils.hash.hashPassword(password, email);
        
        const user = await this.userRepo.create({ name: email.split("@")[0], email, active: true })
            .catch( e => { throw new VexResErr(500, null, "User creation failed."); });

        await this.userAuthProfilesRepo.create({ userId: user._id, provider: "local", password: hashedPassword })
            .catch( async e => { 
                await this.userRepo.delete(user._id);
                await this.userAuthProfilesRepo.deleteWhere({ userId: user._id });
                throw new VexResErr(500, null, "User Auth profile creation failed."); 
            });

        ${useRBAC ? `
        await this.userRoleRepo.create({ userId: user._id, role: RoleEnum.${compilerOptions.useRBAC!.default} })
            .catch( async e => { 
                await this.userRepo.delete(user._id);
                await this.userAuthProfilesRepo.deleteWhere({ userId: user._id });
                throw new VexResErr(500, null, "User role assignment failed."); 
            });` : ''}
${registerTenantLink}

        throw new VexResOk(201, { result: { message: "Registration successful." } });
    }` : ""
}
${localAuth ? `
    @Post("local")
    @SuccessResponse(302, "Redirect")
    async localLogin(
        @Body() body: {
            email: string;
            password: string;
        }
    ): Promise<VexResponse<localLoginResponse>> {
        const { email, password } = body;
        
        const user = await this.userRepo.findOneWhere({ email }${useRBAC ? ', ["userRole", "userAuthProfiles"]' : ', ["userAuthProfiles"]'});
        if (!user) throw new VexResErr(400, null, "incorrect email or password.");
        
        const isMatch = utils.hash.verifyPassword(user, password);
        if (!isMatch) throw new VexResErr(400, null, "incorrect email or password.");

        const redirectUrl = await this.JWTService.assignTokens(user, "local");
        throw new VexResOk(302, { result: { url: redirectUrl } });
    }` : ""}
}
`;
}
