# `app.mode: "dependent"` — 只生成业务表面的项目模式

**Status:** 已实现。
**Scope:** 只改 generator。宿主进程模型不变：一个进程、一个 DataSource、一个连接池。
**Target:** 下一个 patch 版本。

---

## 1. 要解决的问题

一个被宿主项目包含的业务项目，今天被当成可独立部署的应用生成。它不是：进程、数据库、
DataSource、tsoa 路由表都由宿主拥有。

后果是生成结果里有两类无用文件：

- 没有任何文件 import 的基础设施文件（`server.ts`、数据库连接器、请求作用域中间件、
  `_utils`、`_types/vex`）。
- 只在独立部署时有意义的脚手架（`Dockerfile`、`tsoa.json`、`package.json`、`tsconfig.json`、
  登录页静态资源、构建脚本）。

现在靠两种手工手段绕过，本模式让两种手段都不再需要：

1. 手写 pin 文件，把宿主的实现重新导出到本地路径。
2. 手工修改宿主文件，让实体 glob 覆盖到子项目。

两种手段都不安全：pin 文件去掉后，两份 `AsyncLocalStorage` 会各自持有独立的请求存储，
共享立刻静默失效。

## 2. 命名

被选中的值是 `dependent`。它与配置键 `hostDir` 使用同一套词：一个 dependent 项目由宿主
项目托管，`standalone` 是默认值。

考虑过并放弃的词：

| 词 | 放弃原因 |
| --- | --- |
| `headless` | 业界指「无 UI」，与本功能无关 |
| `hosted` | 与 `hostDir` 一致，但没有表达「被包含」这一层 |
| `module` | 与目录名 `modules/` 重复，且模式值是形容词位，用名词读着绕 |
| `plugin` | 暗示可插拔扩展点，实际只是贡献 controller 与 entity |

不加 `headless` 别名：多一条永久警告分支，且词义不准。

## 3. 配置契约

```jsonc
// dependent 项目的 vex.config.json
{
    "rootDir": ".",
    "srcDir": "./src",
    "sysDir": "./src/system",
    "jsonSchemaDir": "./jsonSchema",
    "app": {
        "mode": "dependent",
        "hostDir": "../.."
    },
    "dbType": "sql",
    "tenant": { "enable": true },
    "auth": { "verifyOnly": true }
}
```

```jsonc
// 宿主项目的 vex.config.json
{
    "app": {
        "dependents": ["./src/modules/backoffice", "./src/modules/billing"]
    }
}
```

| 键 | 何时需要 | 含义 |
| --- | --- | --- |
| `app.mode` | 否 | `"standalone"`（缺失即此值）或 `"dependent"` |
| `app.hostDir` | `dependent` 必填 | 宿主项目根目录，相对当前项目 `rootDir` |
| `app.dependents` | 宿主嵌入项目时 | dependent 项目根的列表，相对宿主 `rootDir` |

`vex -i appmode` 把三个键按占位值写入 `vex.config.json`，命令不带值参数，占位值就地编辑：
`hostDir: "path-to-dir-app.mode-host"`，`dependents: ["path-to-dependents-dir"]`。

`app.mode` 不做归一化写回。CLI 不会替用户补 `"standalone"`，缺失即按默认处理。这个模式是
少数场景，需要时手写配置。

校验规则：

- `app.mode` 只接受 `"standalone"` / `"dependent"`。
- `app.hostDir` 在 `dependent` 模式必填，解析为绝对路径。
- `app.hostDir` 解析后等于 `rootDir` 是配置错误。
- `app.hostDir` 指向的目录缺少 §9 列出的宿主文件时失败，错误信息同时给出宿主文件路径和
  解析后的绝对路径。
- `dependent` 模式不允许开启 sign-in 方式（`auth.localAuth`、OAuth provider、`auth.firebase`）。
  宿主签发 token，dependent 只验证。开启时报错，提示改用 `auth.verifyOnly`。
- `dependent` 模式不允许 `tenant.IsolationMode` 为 `"option"` / `"single"`：两者都需要创建
  tenant 的端点，而 dependent 不生成路由与服务。用 `"preSelect"`。

## 4. `dependent` 生成什么

只有业务表面，全部写在 `sysDir` 下：

| 产物 | 说明 |
| --- | --- |
| `_controllers/<Document>Controller.gen.ts` | 每个声明了 `restApi.methods` 的 document 一个 |
| `_controllers/_ControllerFactory.gen.ts` | 本地，不变 |
| `_models/<Document>Model.gen.ts` | TypeORM 实体，必须本地，宿主靠 glob 收集 |
| `_types/<Document>.gen.ts` | 本地 |
| `_types/SchemaName.gen.ts` | 声明了 `x-documentConfig.schema` 时才生成，本地 |
| `_registry/VexFieldRegistry.gen.ts` | 本项目的 map 片段，由宿主合并 |
| `_registry/DataIsolationRegistry.gen.ts` | 同上 |
| `_registry/JoinWhitelistRegistry.gen.ts` | 同上 |

`jsonSchemaDir` 是输入，不生成、不删除。

## 5. `dependent` 不生成什么

| 不生成 | 原因 |
| --- | --- |
| `server.ts` | 宿主是唯一进程 |
| `_routes/**` | 宿主拥有 tsoa 配置与路由表 |
| `tsoa.json`、`src/openapi/**` | 同上 |
| `_services/VexDbConnector.gen.ts` | 宿主拥有连接 |
| `_services/VexDb.gen.ts` | 改为 import 宿主文件 |
| `_services/TypeOrmRepositoryAdapter.gen.ts`、`MongooseRepositoryAdapter.gen.ts` | 只有宿主的 adapter 会运行 |
| `_services/VexSystem.gen.ts` | 宿主启动逻辑 |
| `_services/auth/**` | 兼容 token 的职责在宿主 |
| `_services/AccountStateGuard.gen.ts`、`AccountDeletion.gen.ts`、`TenantService.gen.ts`、Firebase 相关 | 身份域属于宿主 |
| `_middlewares/Authentication.gen.ts` | 改为 import 宿主文件 |
| `_middlewares/JoinWhitelistMiddleware.gen.ts` | 改为 import 宿主文件 |
| `_middlewares/tsoaAuthentication.gen.ts` | 宿主的 tsoa 配置指向自己的 |
| `_middlewares/TenantScope.gen.ts`、`TenantScopeContext.gen.ts` | 宿主请求作用域 |
| `_middlewares/UserContext.gen.ts` | 需要时 import 宿主文件 |
| `_types/vex/**` | 改为 import 宿主文件 |
| `_types/AuthRealm.gen.ts` | 宿主 token 边界 |
| `_roles/**` | RBAC 属于签发 token 的应用 |
| `_utils/**` | 宿主拥有 |
| `Dockerfile`、`package.json`、`tsconfig.json`、`.env`、`README.md`、`scripts/**`、`public/**` | 只在独立部署时需要 |
| tenant 端点 controller | `dependent` 只允许 `preSelect` |

## 6. import 重定向

生成的 controller 今天从同级目录 import 基础设施。`dependent` 模式下前几项指向宿主，模型与
类型保持本地：

| import | `dependent` 模式下解析到 |
| --- | --- |
| `../_types/vex` | `<hostDir>/src/system/_types/vex` |
| `../_services/VexDb.gen` | `<hostDir>/src/system/_services/VexDb.gen` |
| `../_middlewares/Authentication.gen` | `<hostDir>/src/system/_middlewares/Authentication.gen` |
| `../_middlewares/JoinWhitelistMiddleware.gen` | `<hostDir>/src/system/_middlewares/JoinWhitelistMiddleware.gen` |
| `../_middlewares/TenantScope.gen` | `<hostDir>/src/system/_middlewares/TenantScope.gen` |
| `./_ControllerFactory.gen` | 本地，不变 |
| `../_models/<Document>Model.gen` | 本地，不变 |
| `../_types/<Document>.gen` | 本地，不变 |

规则：

1. 用 `path.posix.relative(dirname(outputFile), 宿主目标绝对路径)` 计算 specifier，去掉 `.ts`，
   结果不以 `.` 开头时补 `./`。
2. 不使用 tsconfig path alias。计算的相对路径直接可用，项目移动后重新生成即可。
3. 写入前检查每个宿主目标存在。缺失时以非零码退出，信息同时给出宿主文件与解析后的绝对路径。
4. 所有 specifier 由一个 helper 产出，单测覆盖。

## 7. registry：目录与合并

三个 registry 是按 schema 生成的静态数据表，必须保留。它们被宿主的 adapter 和 middleware
直接 import，所以位置从 `_middlewares/` 移到 `sysDir/_registry/`：它们是数据，不是中间件。

消费者只改 import path，符号名不变：

- `_services/TypeOrmRepositoryAdapter.gen.ts`
- `_services/MongooseRepositoryAdapter.gen.ts`
- `_services/auth/JWTService.gen.ts`
- `_services/oauth/OAuthProfileMap.gen.ts`
- `_middlewares/JoinWhitelistMiddleware.gen.ts`
- `_routes/AuthController.gen.ts`
- `_controllers/TenantController.gen.ts`

### 合并方式

生成期静态合并。宿主生成 registry 时，把自己的条目写成字面量，再把每个 dependent 的片段展开
进来：

```ts
// 宿主: src/system/_registry/DataIsolationRegistry.gen.ts
import { entityIsolation as backoffice_entityIsolation }
    from "../../modules/backoffice/src/system/_registry/DataIsolationRegistry.gen";

export const entityIsolation = {
    ...{
        "OrderEntity": [{ field: "tenantId", source: "user.tenantId", onMissing: "deny" }],
    },
    ...backoffice_entityIsolation,
};
```

由此确定的规则：

1. dependent 的片段只导出自己的 map。`vexUserIdField` 与 `showSoftDeleted` 只由宿主生成，
   不合并：这两个值只被签发 token 的代码和 adapter 读取，dependent 不签发 token。
2. 展开顺序按 `app.dependents` 的数组顺序，结果确定。
3. 合并前检查实体名重复。宿主自己的实体名与任一 dependent 的实体名相同时，生成失败，信息
   列出重名实体与两个来源路径。不静默覆盖：覆盖会悄悄改掉另一份 audit 字段配置。
4. 静态 import，不用运行时注册。漏接线在 `tsc` 报错，不会静默失效。
5. 宿主读到 dependent 的 registry 文件必须已存在。生成顺序是先 dependent 后宿主；文件缺失时
   错误信息说明这一点。
6. 类型（`VexFieldEntry`、`DataIsolationEntry`）在每个项目各定义一份，结构兼容即可。宿主与
   dependent 用不同 vex 版本生成时按 §8 警告。

`JoinWhitelistRegistry` 保持 default export，middleware 只改 import path。

## 8. 陈旧文件与版本记录

1. `sysDir` 内沿用现有清理规则：`cleanupStaleFiles()` 删除本轮未写入的所有文件。`dependent`
   模式切过来后，旧的 `_middlewares/*Registry.gen.ts`、pin 的 `_services/VexDb.gen.ts` 等会被
   这个机制删除。
2. `rootDir` 下的脚手架（`package.json`、`tsconfig.json`、`.env`、`Dockerfile`、`scripts/`、
   `public/`）不再生成，也不删除。遗留文件由人处理。
3. `.vex/meta.json` 记录 `hostVexVersion`：生成时读宿主的 `.vex/meta.json` 的
   `lastGeneratedVersion`。宿主版本与本次生成版本不一致时警告。

## 9. 宿主契约（文档约束，不生成）

宿主若要嵌入 dependent，必须：

1. 在 `VexDbConnector` 的实体 glob 中加入 `modules/*/src/system/_models/*.gen.{ts,js}`。
2. 把 dependent 的 controller 收集进 tsoa（一个重新导出的清单文件即可）。
3. 在 `synchronize` 之前创建 dependent 声明的 PostgreSQL schema。
4. 在 `app.dependents` 中登记 dependent 目录，使 registry 合并生成。
5. 在 dependent 的 API 前缀上挂载守卫。

生成时检查的宿主文件：

| `hostDir` 下路径 |
| --- |
| `src/system/_services/VexDb.gen.ts` |
| `src/system/_middlewares/Authentication.gen.ts` |
| `src/system/_middlewares/JoinWhitelistMiddleware.gen.ts` |
| `src/system/_types/vex/index.ts` |

## 10. 验收

1. `app.mode: "dependent"` 加正确 `hostDir` 时 `vex` 退出码 0。
2. 生成集合等于 §4 的列表；`sysDir` 下不出现 `_services/`、`_utils/`、`_types/vex/`、`_routes/`。
3. 生成文件没有孤儿：每个生成文件至少被宿主或本项目的一个文件 import。
4. 宿主 `npx tsc -p .` 通过，dependent 源码由宿主 tsconfig 一并编译。
5. 宿主的 route 输出与改动前一致。
6. 对运行中的宿主做冒烟：带 token 的创建与列表请求成功，`createdBy` 写入 token 里的用户 id。
7. 删除 dependent 的 identity document 后重新生成成功（§11.1）。
8. `standalone` 模式不受影响：除 registry 路径变化外，生成的文件集合与字节不变。

## 11. 校验变化

1. **identity 来源。** `dependent` 模式不要求存在 `x-vexData: "userId"` 的 document。身份来自
   token，audit 列由宿主的 adapter 写入。这一条只跳过「必须有 identity 字段」的检查；
   `createdBy` / `updatedBy` 仍要求 `string` + UUID 类型。
2. **tenant 检查。** `tenant.enable` 的 identity document 与 `UserTenant` 检查只对开启 sign-in
   的项目生效，`dependent` 模式本来就跑不到，无需新增豁免。`UserTenant` 由宿主拥有。
3. **路由与 spec 不生成。** 无 `tsoa.json`、`_routes`、`src/openapi`。
4. **RBAC / deleteAccount。** `verifyOnly` 本身已禁止两者，沿用现有配置错误。

## 12. 风险

| 风险 | 处理 |
| --- | --- |
| 宿主路径移动或宿主重新生成 | 生成期检查宿主文件存在；记录并比较 `hostVexVersion` |
| 两个 dependent 声明同名实体 | 合并前检查，重名直接失败 |
| 宿主与 dependent 版本不同导致类型漂移 | `hostVexVersion` 警告 |
| 生成的 specifier 过深难读 | 一个单测覆盖的 helper；alias 暂不做 |
| 宿主忘记登记 `app.dependents` | dependent 的 registry 不被引用，§10.3 的孤儿检查会失败 |

## 13. 范围外

- 运行时行为：仍是一个进程、一个 DataSource、一个连接池。
- `standalone` 模式及其脚手架。
- 跨项目数据访问。
- 从 dependent 产出可独立部署的应用。
- 宿主已有 `VexDbConnector` 的实体 glob 改造，本文只陈述契约。

## 14. 实现位置

| 位置 | 变化 |
| --- | --- |
| `src/preprocess/projectMode.ts`（新增） | 读取并校验 `app.mode` / `app.hostDir` / `app.dependents`，解析宿主路径，产出 import specifier |
| `src/utils/configChecker.ts` | §3 的校验 |
| `src/index.ts` | 单一 gate 编排：`dependent` 模式跳过的生成器与模板复制 |
| `src/generators/controller/controller.template.ts` | import 块参数化，`dependent` 模式渲染宿主 specifier |
| `src/generators/middlewares/*Registry.generator.ts` | 输出目录改到 `sysDir/_registry`；加合并块与重名检查 |
| `src/templates/_services/*`、`src/templates/_middlewares/JoinWhitelistMiddleware.ts` | registry import path 改为 `_registry/` |
| `src/generators/**` 中被跳过的部分 | 由 `index.ts` 统一跳过，生成器自身签名不变 |
| `src/utils/common.ts` | `.vex/meta.json` 记录 `hostVexVersion` |
| `test/` | `projectMode` 单测、controller import 断言、`dependent` 与 `dependent + verifyOnly` 的 golden 场景 |
