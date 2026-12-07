# 删除账号统一 tombstone + realm token 边界

状态：草案，决策已定（见「已定决策」）。
范围：只改 VeryExpress 生成器（本仓）。应用侧（admin backend / fnb app-api）的改动不在本计划内。

## 已定决策

| # | 决策 |
|---|---|
| 1 | quit-tenant 由 vex 生成，并做进 StarterUI |
| 2 | 端点路径 `POST /api/auth/quit-tenant` |
| 3 | 删账号不要求 tenant context |
| 4 | 配置键 `auth.realm`，claim 名 `realm` |
| 5 | 配置了 realm 时，缺少 realm claim 的 token 一律拒绝 |
| 6 | 删账号清理该账号在**全部** tenant 的业务行（账号级删除，与全局 tombstone 一致） |

## 背景

两个决定：

1. **删除账号一律 tombstone。** 「只退出当前 tenant」是另一个动作，不叫删账号。
2. **realm 作为 token 边界。** 每个 build 固定一个 realm，token 只能在本 realm 使用。

当前代码与决定 1 冲突：tenant 开启时 `AccountDeletionService` 只删 `UserTenant` 映射，不写 tombstone（[accountDeletion.generator.ts:166-183](../src/generators/services/accountDeletion.generator.ts#L166-L183)，说明见 [accountDeletion.md:152-164](features/accountDeletion.md#L152-L164)）。

当前代码与决定 2 冲突：`JWTService` 签发与 `Authentication` 校验都没有 realm 概念，只验签名（[JWTService.ts:38-60](../src/templates/_services/auth/JWTService.ts#L38-L60)、[Authentication.ts:39-46](../src/templates/_middlewares/Authentication.ts#L39-L46)）。两个 build 共用 `JWT_SECRET0..9` 时，admin 的 token 能通过 verify-only build 的校验。

## 改动一：删除账号 = tombstone

### 行为定义

`AccountDeletionService.deleteSelf()` 在任何 tenant 模式下都写 tombstone，并清理该账号的全部痕迹。

顺序（失败点决定重试语义）：

1. `removeCredentials(userId)` — auth profiles、roles、sessions。先做，堵住重新登录。
2. **读取映射** — `listUserTenants(userId)`，得到该账号的全部 tenant id。必须在删除映射之前读。
3. **清理业务行** — 按映射逐 tenant 执行（见下节）。
4. `softDelete(userId, TOMBSTONE)` — 写 marker 与脱敏字段，返回 `updatedAt` 作为 `tombstonedAt`。
5. **删除全部映射** — `removeAllUserTenants(userId)`，计数写进 `deleted.userTenants`。

规则：

- 第 1、4 步失败 → 账号仍然活着，可重试。
- 第 5 步失败 → 账号已死，但残留映射。重复调用必须继续清理：tombstone 已存在时跳过第 1、4 步，继续第 2、3、5 步，`tombstonedAt` 返回空字符串表示「本次没有新写 marker」。空字符串语义写进类型注释。
- 映射放在最后删，这样中途失败时仍能重新枚举 tenant。

### deleteTables 跨 tenant 清理

业务行清理今天已由 vex 处理，不是项目手写：

- 生成期：`collectDeleteTablePlans` 解析 `deleteTables` 每一项的关联字段（`x-foreignKey` 指向身份文档，否则 `userId`），解析失败直接让生成报错。
- 运行期：`removeRelated(userId)` 逐表删除。文档声明 `x-vexData: "softDelete"` 时逐行 `softDelete`，否则 `deleteWhere`。

清理走 repository，隔离规则会追加 tenant 条件。因此按 tenant 分组执行：

| 文档是否带 `user.tenantId` 隔离规则 | 执行方式 |
|---|---|
| 是 | 对每个 tenant id，`UserContext.run({ tenantId }, () => removeRelated(userId))` |
| 否 | 只执行一次，不带 tenant override |

生成期就能分出这两组（`collectDeleteTablePlans` 已读过每个文档的隔离规则），所以生成的代码是两段，而不是盲目循环。带 tenant 规则的组如果映射为空则不执行。

`UserContext.run` 会合并到外层 store，不会擦掉认证信息（[tenantIsolation.md:112-114](features/tenantIsolation.md#L112-L114)）。

`related` 是跨 tenant 汇总的行数。

### 不要求 tenant context

- 去掉 `400 Tenant is required for account deletion` 分支。
- 删账号端点不再附加 `TenantScope.middleware`（[authController.template.ts:37](../src/generators/routes/authController.template.ts#L37)）。
- 枚举来自 `UserTenant`，该文档没有隔离规则，所以无 context 也能读。

### 响应契约

`deleteAccountResponse`（[auth.ts:46](../src/templates/_types/auth.ts#L46)）：

| 字段 | 新语义 |
|---|---|
| `userId` | 不变 |
| `tombstonedAt` | 本次写入 marker 的时间；已 tombstoned 时为空字符串 |
| `deleted` | `{ authProfiles, userRoles, sessions, userTenants }`，`userTenants` = 本次移除的映射数 |
| `related` | 各 `deleteTables` 文档移除行数，跨 tenant 汇总 |
| `tenantId` | 移除。删账号是账号级动作，不再报告单个 tenant |

### quit-tenant（vex 生成 + StarterUI）

只删一条 `UserTenant`，不碰身份、不碰凭据、不写 marker。

- `POST /api/auth/quit-tenant`：`userId` 来自 `UserContext`，`tenantId` 来自请求上下文（`preSelect` 的 header、`single`/`option` 的 claim）。
- 映射不存在 → `404`。
- 返回 `{ tenantId, removed: 1 }`。
- `single` 模式下退出后账号剩 0 条映射：下次登录不带 claim（现状行为，[tenantIsolation.md:133-146](features/tenantIsolation.md#L133-L146)），tenant 端点 `401`。
- StarterUI 增加 `/quit_tenant` 页面与入口链接，形态对齐现有 `/delete_account`：文案说明「不是删除账号」，成功后客户端清掉 token。

`StarterUIConfig.quitTenant` 必须**可选且默认 true**，理由同 `deleteAccount`：`server.ts` 生成一次后不再覆盖，必填字段会让已有项目编译失败（[accountDeletion.md:183-185](features/accountDeletion.md#L183-L185)）。

### 生成器改动

| 文件 | 改动 |
|---|---|
| [accountDeletion.generator.ts](../src/generators/services/accountDeletion.generator.ts) | 合并 `tenantBranch` 与默认分支；两段式业务行清理；映射枚举与收尾清理；幂等分支继续清理 |
| [authController.template.ts](../src/generators/routes/authController.template.ts) | 删账号不再挂 `TenantScope`；新增 quit-tenant 路由 |
| [tenantService.generator.ts](../src/generators/services/tenantService.generator.ts) | 新增 `removeAllUserTenants(userId)` |
| [StarterUI.ts](../src/templates/_routes/StarterUI.ts) | `/quit_tenant` 页面与入口链接 |
| [server.template.ts](../src/generators/app/server.template.ts) | 透传 `quitTenant` 选项 |
| [auth.ts](../src/templates/_types/auth.ts) | `deleteAccountResponse` 字段调整；新增 quit-tenant 响应类型 |
| [accountDeletion.md](features/accountDeletion.md) / [tenantIsolation.md](features/tenantIsolation.md) | 现在时重写删除章节；新增 quit-tenant 章节 |
| `docs/releaseNote/` | 行为变更 + 迁移 |

### 测试与验收

- golden：`sql-tenant` / `sql-tenant-header` / `sql-tenant-single` 三个场景重生成。
- e2e：`test/e2e/tenant.test.ts` 删除断言改为 `tombstonedAt` 非空、`deleted.userTenants` 等于映射数、`related` 覆盖多个 tenant；`tenantSingle.test.ts` 打开 `deleteAccount` 并新增用例；新增 quit-tenant 用例（退出后账号仍可登录/刷新，只有该 tenant 失效）。
- 验收标准：tenant 各模式删除后 `User` 行 `deleted = true`、`email = NULL`，该账号在所有 tenant 的业务行按声明的软删/硬删策略消失，所有 `UserTenant` 行消失，旧 token 被 `AccountStateGuard` 拒绝；无 tenant context 时仍完成全部清理；quit-tenant 只影响一条映射。

## 改动二：realm token 边界

### 行为定义

每个 build 声明自己的 realm。token 带 `realm` claim，校验时比对。

- 未配置 realm → 行为与现在相同（不签 claim、不校验）。
- 配置后：
  - 签发：access token 与 refresh token 都带 `realm`。
  - 校验：`Authentication.middleware`（普通与 verify-only 两个变体）发现 token 缺少 `realm` 或值不匹配 → `401`（决策 5）。
  - 中间件之后一切不变：`UserContext`、isolation、RBAC、tenant 逻辑都不感知 realm。

### 配置

```jsonc
"auth": {
    "realm": "admin"   // 可选；未设置 = 关闭
}
```

- 生成期常量，运行时不可改。
- 校验：非空字符串、`[A-Za-z0-9._-]`、长度上限 64。

### 实现要点

模板文件是静态复制，不能直接读配置。做法：

1. 新增生成文件 `_types/AuthRealm.gen.ts`，导出 `authRealm: string | undefined`。始终生成，未配置时为 `undefined`。
2. `JWTService` 与两个 `Authentication` 变体始终 import 它：
   - `JWTService.tokenPayload` / refresh payload 拼进 `realm`（值为 `undefined` 时不写入）。
   - `Authentication` 在验签后比对；`authRealm === undefined` 时跳过。
3. `JWTService` 保持单文件模板，不引入配置分支。

### 生成器改动

| 文件 | 改动 |
|---|---|
| [types.ts](../src/types/types.ts) | `auth.realm?: string` |
| [generator.ts](../src/utils/generator.ts) | 读取与校验 helper |
| 新增 `_types/AuthRealm.gen.ts` 生成器 | 常量 |
| [JWTService.ts](../src/templates/_services/auth/JWTService.ts) | 签 `realm` claim |
| [Authentication.ts](../src/templates/_middlewares/Authentication.ts) | 校验 realm |
| [authentication.generator.ts](../src/generators/middlewares/authentication.generator.ts) | verify-only 变体校验 realm |
| [authController.template.ts](../src/generators/routes/authController.template.ts) | refresh 保留 realm claim |
| `docs/appGenerated/auth.md` | realm 语义与共享密钥的关系 |
| `docs/releaseNote/` | 条目 + 迁移 |

### 兼容与迁移

- 默认关闭，现有项目不生成 claim，不校验。
- 开启后，旧 token（无 claim）在切换瞬间失效。access token 默认 1h，滚动窗口写进 release note。
- 两个 build 必须配置**不同**的 realm 才有效果。

### 测试与验收

- 单元：realm 值校验；claim 拼接与缺失拒绝。
- golden：新增配置/不配置两个场景。
- e2e：A 应用签发 token → B 应用（不同 realm）拒绝；同 realm 接受；无 realm 配置时旧行为不变。
- 验收标准：跨 realm token `401`；同 realm 正常；未配置应用的 golden 只多一个 `AuthRealm.gen.ts` 文件。

## 明确不做

- 不改身份表模型：不引入 `accountKind`，不在一个 build 内放两张身份表。
- 不做同进程多 realm。
- 不改 tenant mode 语义：一个 build 仍然只有一个 `IsolationMode`。
- 不合并 quit-tenant 与删账号。
- 不碰应用侧 schema、迁移与部署配置。

## 拆卡建议

两个改动在 `authController.template.ts` 上重叠，**不能并行**：

| 顺序 | 卡 | 文件足迹 | 验收 |
|---|---|---|---|
| 1 | 删账号统一 tombstone + 跨 tenant 清理 + quit-tenant + StarterUI 页面 | `src/generators/services/accountDeletion.generator.ts`、`src/generators/services/tenantService.generator.ts`、`src/generators/routes/authController.template.ts`、`src/generators/app/server.template.ts`、`src/templates/_routes/StarterUI.ts`、`src/templates/_types/auth.ts`、`docs/features/accountDeletion.md`、`docs/features/tenantIsolation.md`、`test/e2e/tenant*.ts`、golden | 各模式删除后 marker 置位、全部映射清空、各 tenant 业务行按策略清掉；quit-tenant 只删一条映射 |
| 2 | realm token 边界 | `src/types/types.ts`、`src/utils/generator.ts`、`src/templates/_services/auth/JWTService.ts`、`src/templates/_middlewares/Authentication.ts`、`src/generators/middlewares/authentication.generator.ts`、`src/generators/routes/authController.template.ts`、新生成器、golden | 跨 realm `401`；未配置时行为不变 |

卡 1 落地并集成后再派卡 2。
