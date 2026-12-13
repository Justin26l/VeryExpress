# Dependent Mode — a project inside a host project

`app.mode: "dependent"` generates only the business surface of a project. The host project keeps
the server, the database connection, the tsoa route table and the shared middleware; the dependent
project keeps its JSON Schemas, controllers, entities and types, and imports the host's
infrastructure instead of containing a copy.

Design record: [`docs/plan/dependent-mode.md`](../plan/dependent-mode.md).

## Configuration

```jsonc
// dependent project
{
    "rootDir": ".",
    "srcDir": "./src",
    "sysDir": "./src/system",
    "jsonSchemaDir": "./jsonSchema",
    "dbType": "sql",
    "app": {
        "mode": "dependent",
        "hostDir": "../.."
    },
    "auth": { "verifyOnly": true },
    "tenant": { "enable": true, "IsolationMode": "preSelect" }
}
```

```jsonc
// host project
{
    "app": {
        "dependents": ["./src/modules/backoffice", "./src/modules/billing"]
    }
}
```

| Key | Meaning |
| --- | --- |
| `app.mode` | `"standalone"` when absent. Only `"standalone"` and `"dependent"` are accepted. |
| `app.hostDir` | Host project root, relative to `rootDir`. Required in dependent mode. |
| `app.dependents` | Projects this one embeds, relative to `rootDir`. Their registry files are merged into this project's `_registry/`. |

Generation stops when:

- `app.hostDir` resolves to `rootDir` — a project cannot host itself.
- The host is missing a required generated file. The error names the host file and its resolved
  absolute path.
- A sign-in method is enabled in a dependent project. The host signs users in; a dependent project
  only verifies tokens (`auth.verifyOnly`).
- `tenant.IsolationMode` is `"option"` or `"single"` in a dependent project. Both need the tenant
  endpoints, which live in the project that signs users in. Use `"preSelect"`.

### Scaffolding the keys

`vex -i appmode` writes the three keys into `vex.config.json` with placeholder values and exits:

```jsonc
"app": {
    "mode": "dependent",
    "hostDir": "path-to-dir-app.mode-host",
    "dependents": ["path-to-dependents-dir"]
}
```

The command takes no value arguments. Edit the placeholders in place. `mode: "standalone"` and an
empty `dependents` list turn the scaffold back into a plain standalone project. Generating before
the placeholders are replaced fails at the host check, which names the placeholder path.

## What is generated

| Path under `sysDir` | Note |
| --- | --- |
| `_controllers/<Document>Controller.gen.ts` | one per document with `restApi.methods` |
| `_controllers/_ControllerFactory.gen.ts` | base class shared with the host's controllers |
| `_models/<Document>Model.gen.ts` | TypeORM entity; the host's entity glob collects it |
| `_types/<Document>.gen.ts` | request/response interfaces |
| `_types/SchemaName.gen.ts` | only when a document declares `x-documentConfig.schema` |
| `_registry/VexFieldRegistry.gen.ts` | audit-field map fragment |
| `_registry/DataIsolationRegistry.gen.ts` | isolation-rule map fragment |
| `_registry/JoinWhitelistRegistry.gen.ts` | join map fragment |

Nothing else is written. `jsonSchemaDir` is input and is never deleted.

A dependent project owns no `server.ts`, `_routes/`, `_services/`, `_middlewares/`, `_utils/`,
`_types/vex/`, `_roles/`, `tsoa.json`, `src/openapi/`, or deploy scaffold (`Dockerfile`,
`package.json`, `tsconfig.json`, `.env`, `README.md`, `scripts/`, `public/`).

## Import redirection

Controllers import infrastructure through computed relative paths, so no tsconfig path alias is
needed and a moved project is fixed by regenerating:

| Import | Resolves to |
| --- | --- |
| `_types/vex` | `<hostDir>/src/system/_types/vex/index.ts` |
| `_services/VexDb.gen` | `<hostDir>/src/system/_services/VexDb.gen.ts` |
| `_middlewares/Authentication.gen` | `<hostDir>/src/system/_middlewares/Authentication.gen.ts` |
| `_middlewares/JoinWhitelistMiddleware.gen` | `<hostDir>/src/system/_middlewares/JoinWhitelistMiddleware.gen.ts` |
| `_middlewares/TenantScope.gen` | `<hostDir>/src/system/_middlewares/TenantScope.gen.ts` |
| `_models/<Document>Model.gen`, `_types/<Document>.gen`, `_controllers/_ControllerFactory.gen` | local |

Only the imports a controller actually uses are resolved, so a host without the tenant module is
not a problem for a controller that never mounts it.

## Registry merge

The three registries are static data tables generated from each project's schemas. They live under
`_registry/` because they are data, not middleware. A project with `app.dependents` spreads every
dependent's fragments into its own registry file, so the adapters and the join middleware keep
importing one registry:

```ts
import { entityIsolation as backoffice_entityIsolation }
    from "../../modules/backoffice/src/system/_registry/DataIsolationRegistry.gen";

export const entityIsolation = {
    "OrderEntity": [{ field: "tenantId", source: "user.tenantId", onMissing: "deny" }],
    ...backoffice_entityIsolation,
};
```

- `vexUserIdField` and `showSoftDeleted` stay properties of the project that owns the adapters and
  mints tokens. A dependent project's fragment exports only the maps.
- Two projects declaring the same entity name stop generation. Spreading would silently replace one
  project's audit or isolation configuration with the other's.
- Imports are static: a missing or renamed export fails the host's `tsc` run.
- Generation order is dependent first, then the project that embeds it. A missing fragment fails
  with a message saying so.

## Host contract

A host that embeds a dependent project must:

1. Add `modules/*/src/system/_models/*.gen.{ts,js}` to the entity glob in its `VexDbConnector`.
2. Collect the dependent's controllers for tsoa (a manifest file re-exporting them is enough).
3. Create the dependent's declared PostgreSQL schemas before `synchronize`.
4. Register the dependent under `app.dependents` so its registries are merged.
5. Mount the dependent's guards under its API prefix.

Required host files, checked at generation time:

```
src/system/_services/VexDb.gen.ts
src/system/_middlewares/Authentication.gen.ts
src/system/_middlewares/JoinWhitelistMiddleware.gen.ts
src/system/_types/vex/index.ts
```

## Stale files

`sysDir` follows the usual cleanup rule: files not written by the current run are removed. A project
that switches to dependent mode therefore loses its old `_middlewares/*Registry.gen.ts` and pinned
`_services/*.gen.ts` automatically. Files outside `sysDir` (`package.json`, `tsconfig.json`, `.env`,
`Dockerfile`, `scripts/`, `public/`) are neither generated nor removed; delete them by hand.

`.vex/meta.json` records `hostVexVersion`, the version the host project was generated with. A
mismatch prints a warning: shared types can differ between versions.

## Tests

- `test/unit/projectMode.test.ts` — mode resolution, host checks, import specifiers, controller imports.
- `test/unit/registryMerge.test.ts` — fragment parsing, merge lines, duplicate detection.
- `test/dependent.test.ts` — structural guarantees: file set, no host-owned infrastructure, no
  unreferenced generated file.
- `test/fixtures/scenarios/sql-dependent`, `test/fixtures/scenarios/sql-host-dependents` — golden
  scenarios.
