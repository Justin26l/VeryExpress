# Requirement — `app.apiPathPrefix`: a project-level segment in front of every resource path

**Status:** implemented in `src/preprocess/apiPathPrefix.ts`.
**Scope:** generator only. An application adopts it by setting one config key and regenerating.
**Target:** next minor release.

---

## 1. Why

One deployed process can compose several vex projects: a root project (system) and one project
per business module. Each project generates its controllers from its own `jsonSchemaDir`.

Today every generated controller gets

```
@Route("<documentName.toLowerCase()>")
```

so every resource of every project lands on `/api/<resource>`. Consequences:

1. Two projects cannot both own a document with the same name. `MenuItem` in a menu module and
   `MenuItem` in another module produce the same route; tsoa fails on duplicate routes, or one
   controller silently shadows the other.
2. A URL does not say which project owns it. `/api/tax` could belong to either project.
3. Consumers cannot scope a guard, a client, a permission catalog or an API gateway rule by path.

A prefix has to sit in the route string, because tsoa derives `fullPath` as
`basePath + controllerPath + methodPath`, and `basePath` is one value per generation run. Only the
generator writes `controllerPath`.

## 2. Config contract

`vex.config.json`:

```jsonc
{
    "app": {
        "apiPathPrefix": "none" | "custom" | "schema"
    }
}
```

- Key is optional. Absent = `"none"`.
- `vex` writes the key with its default into `vex.config.json` on the next run, like other `app.*`
  defaults.
- Unknown value stops generation with an error naming the accepted values.

## 3. Modes

The generator resolves one prefix per document, then builds the route:

```
prefix ? `${prefix}/${documentName.toLowerCase()}` : documentName.toLowerCase()
```

| `apiPathPrefix` | Prefix source | `MenuItem.json` result |
| --- | --- | --- |
| `none` | none | `@Route("menuitem")` |
| `custom` | `x-documentConfig.restApi.pathPrefix` | `@Route("app/menuitem")` |
| `schema` | `x-documentConfig.schema` | `@Route("app/menuitem")` |

Per-mode rules:

1. **`none`** — every controller keeps today's route. Output is byte-identical to the current
   generator.
2. **`custom`** — a document without `restApi.pathPrefix` gets no prefix and keeps
   `documentName.toLowerCase()`. One project may therefore keep some documents flat and prefix
   others.
3. **`schema`** — the prefix is the document's PostgreSQL schema name. A document without `schema`,
   or with `"schema": "public"`, gets no prefix, because `public` is the absence of a schema, not a
   namespace. The API segment and the database schema then share one name, so a module is one word
   in both places.

`restApi.pathPrefix` is ignored when the mode is `schema`, and vice versa. A document never carries two
prefixes.

## 4. Schema extension

```jsonc
"x-documentConfig": {
    "documentName": "MenuItem",
    "schema": "app",
    "restApi": {
        "methods": ["get", "getList", "post", "patch", "delete"],
        "pathPrefix": "app"
    }
}
```

`restApi.pathPrefix` — `string`, optional, one or two path segments (`app`, `v1/app`).

## 5. Validation

1. A prefix is one or two segments: no empty segment, no whitespace, no trailing `/`.
2. Allowed shape: every segment matches `^[a-z][a-z0-9_-]*$`. Lowercase only, because generated
   routes are lowercase. A PostgreSQL schema named in uppercase is legal for the database and
   illegal for the route, so generation stops and names both facts.
3. `api` is rejected as a prefix. Generated routes already sit under the configured `basePath`
   (`/api` in every sample), so `/api/api/...` is never intended.
4. After prefixes are resolved, two generated controllers may not share a route. Generation stops
   with both document names and the colliding route.
5. `restApi.pathPrefix` present while the mode is not `custom` is not an error. It is inert, and the
   generator says so once per run, so an application switching modes sees the stale key.
6. `dbType: "mongo"` ignores `schema` for the database. In `schema` mode it has no prefix source,
   so generation warns and produces flat routes.

## 6. Generated output affected

Only the class decorator of a document controller:

| File | Change |
| --- | --- |
| `_controllers/<Doc>Controller.gen.ts` | `@Route("<prefix>/<doc>")` |
| `_routes/tsoa_routes.ts` (tsoa output) | paths carry the prefix |
| `openapi/swagger.json` (tsoa output) | `paths` carry the prefix, relative to `servers` |

Unchanged:

- `@Tags`, controller class names, generated type names.
- Table names, entity names, `schema` handling, `keyPrefix`, indexes, relations.
- `RoleBaseAccessControl.middleware(<DocName>)`, `JoinWhitelistMiddleware`, `Authentication`,
  `TenantScope` — all keyed by document name or applied app-wide.
- The auth controller (`@Route("auth")`), the tenant controller (`@Route("tenant")`), and every
  hand-written controller. Only document controllers are affected.

## 7. Backward compatibility

Default `none` keeps existing output identical, so existing golden scenarios do not change and
existing projects need no migration.

An application that sets a prefix changes its public contract. That is a breaking change for its
clients and belongs to a minor version bump plus a release note.

## 8. Acceptance

1. Golden scenario "prefix none": output identical to the current golden.
2. Golden scenario "prefix from document": two documents, one with `restApi.pathPrefix`, one
   without. The prefixed controller carries the segment; the other stays flat.
3. Golden scenario "prefix from schema": one document with `schema: "app"`, one with no `schema`,
   one with `schema: "public"`. Only the first carries the segment.
4. Error cases: uppercase prefix, prefix containing `/`, prefix `api`, two documents resolving to
   the same route, unknown `apiPathPrefix` value. Each stops generation with a message naming the
   document and the bad value.
5. `mongo` target in `schema` mode warns and produces flat routes.

## 9. Documentation to update with the change

- `docs/vexJsonSchema.md` — `app.apiPathPrefix`, `restApi.pathPrefix`, and the prefix interaction
  inside the `schema` section.
- `docs/architecture/templates.md` / conventions table — "REST route" stops being
  `documentName.toLowerCase()` alone.
- `docs/releaseNote/<version>.md` — the new key, the default, and how an application adopts it.

## 10. Decisions

1. Mode names stay `none` / `custom` / `schema`.
2. A prefix spans up to two segments, so `v1/app` is legal. `schema` mode always produces one.
3. In `schema` mode `public` and an absent `schema` both produce no prefix.
