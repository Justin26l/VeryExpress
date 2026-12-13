# VeryExpress JSON Schema Reference

Schema files live in `jsonSchema/` (configured via `vex.config.json → jsonSchemaDir`).  
Each `.json` file defines one REST resource. Filename must match `x-documentConfig.documentName`.

---

## Top-level structure

```jsonc
{
    "type": "object",
    "x-documentConfig": { ... },
    "properties": { ... },
    "required": ["field1", "field2"],
    "additionalProperties": false
}
```

---

## `x-documentConfig`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `documentName` | `string` | yes | Resource name. Must match filename (e.g. `User.json` → `"User"`). Used as collection name, controller class, route prefix. |
| `methods` | `array<schemaMethod>` | yes | REST methods to generate. See values below. |
| `uniqueIndex` | `array<array<string>>` | no | Compound unique index definitions, e.g. `[["email"], ["userId","role"]]`. The SQL entity names the constraint `unique_<table>_<columns>`, so two documents may declare the same column set. |
| `isolation` | `array<object>` | no | Query terms the repository adds to every read and write. `{ field, source, onMissing }` — see [isolation rules](#isolation-rules). |
| `dataIsolation` | `object` | no | Legacy single-field form: `{ "field": "ownerId" }`. Normalized into `isolation`. |
| `schema` | `string` | no | PostgreSQL schema the table is created in. Defaults to `public`. SQL target only. See [named schemas](#named-schemas). |
| `restApi.pathPrefix` | `string` | no | One or two lowercase route segments in front of the document route. Read when `app.apiPathPrefix` is `custom`. See [route prefixes](#route-prefixes). |

### `methods` values

| Value | HTTP | Description |
| --- | --- | --- |
| `get` | `GET /:id` | Get single document by id |
| `getList` | `GET /` | Get paginated list |
| `post` | `POST /` | Create document |
| `put` | `PUT /:id` | Full replace |
| `patch` | `PATCH /:id` | Partial update |
| `delete` | `DELETE /:id` | Delete document |

### Isolation rules

```jsonc
"isolation": [
    { "field": "tenantId", "source": "user.tenantId", "onMissing": "deny" },
    { "field": "ownerId",  "source": "user._id",      "onMissing": "skip" }
]
```

| Key | Values |
| --- | --- |
| `field` | a `string` property of the document |
| `source` | `user._id` (authenticated user) or `user.tenantId` (verified tenant) |
| `onMissing` | `skip` (no term) or `deny` (`403`). Default: `skip` for `user._id`, `deny` for `user.tenantId` |

`user.tenantId` requires `vex.config.tenant.enable`. The rule's field is server-managed: it is omitted from
the request payload, stripped from caller data, and stamped from the request context on create.
See [`docs/features/dataIsolation.md`](features/dataIsolation.md) and
[`docs/features/tenantIsolation.md`](features/tenantIsolation.md).

### Named schemas

`schema` places one document's table in a named PostgreSQL schema. The value is a plain
identifier (`^[A-Za-z_][A-Za-z0-9_]*$`); anything else stops generation.

```jsonc
"x-documentConfig": {
    "documentName": "Task",
    "schema": "kernel",
    "methods": ["get", "getList"]
}
```

The generated entity carries both the schema and the table name:

```ts
@Entity({ schema: vexDbSchemas.kernel, name: "task" })
```

Consequences:

- The generated app creates every declared schema at startup (`CREATE SCHEMA IF NOT EXISTS`) before
  TypeORM synchronize builds tables, so a fresh database needs no manual step. `public` is never
  created: PostgreSQL already has it.
- `_types/SchemaName.gen.ts` holds the union of every declared schema and the same values as the
  runtime list `vexDbSchemas`. It is written only when at least one document declares one.
- A document without `schema` stays in `public`, and its entity keeps the bare table decorator
  `@Entity("task")`.
- Foreign keys are not supported across schemas. Generation warns when a relation points at a
  document in a different schema.
- `dbType: "mongo"` ignores the key; generation warns.

### Route prefixes

`app.apiPathPrefix` in `vex.config.json` puts a project segment in front of every generated document
controller route:

| Value | Prefix source | `MenuItem.json` result |
| --- | --- | --- |
| `none` (default) | none | `@Route("menuitem")` |
| `custom` | `x-documentConfig.restApi.pathPrefix` | `@Route("app/menuitem")` |
| `schema` | `x-documentConfig.schema` | `@Route("app/menuitem")` |

A prefix is one or two lowercase segments (`^[a-z][a-z0-9_-]*$` each, e.g. `app` or `v1/app`).
`api` is refused: generated routes already sit under `tsoa.json`'s `basePath`.

```jsonc
"x-documentConfig": {
    "documentName": "MenuItem",
    "schema": "app",
    "restApi": {
        "methods": ["get", "getList"],
        "pathPrefix": "app"
    }
}
```

- A document without a prefix source keeps its flat route, so one project may mix both shapes.
- In `schema` mode a document with no `schema`, or with `"schema": "public"`, stays flat: `public` is
  the absence of a schema, not a namespace.
- `restApi.pathPrefix` is read only in `custom` mode. Declaring it in another mode warns once per
  run and changes nothing.
- `schema` mode needs the SQL target. `dbType: "mongo"` has no schema to read, so it warns and keeps
  every route flat.
- Two documents that resolve to the same route stop generation, because tsoa rejects duplicate
  controller paths.
- `tenant.scope` matches request paths. A project that turns a prefix on updates those values too.

```ts
// _controllers/MenuItemController.gen.ts, with app.apiPathPrefix: "schema"
@Route("app/menuitem")
@Tags("MenuItem")
```

---

## Project mode

`app.mode` in `vex.config.json` decides whether this project is a deployable app or a project
inside another one:

| Value | Meaning |
| --- | --- |
| `standalone` | Default. Generates a complete app: server, routes, services, middlewares, scaffold. |
| `dependent` | Generates only controllers, entities, types and registry fragments. Infrastructure is imported from the host project named by `app.hostDir`; deploy scaffold is not generated. |

A host lists the projects it embeds under `app.dependents`. Their registry files are merged into
the host's `_registry/` output.

```jsonc
// dependent project
{ "app": { "mode": "dependent", "hostDir": "../.." } }

// host project
{ "app": { "dependents": ["./src/modules/backoffice"] } }
```

Full contract: [`docs/features/dependentMode.md`](features/dependentMode.md).

---

## Property fields

| Field | Type | Description |
| --- | --- | --- |
| `type` | `string` | JSON Schema type: `string`, `number`, `integer`, `boolean`, `object`, `array` |
| `required` | `boolean` | Marks field as required in API validator |
| `format` | `string` | JSON Schema format hint, e.g. `email`, `date-time` |
| `index` | `boolean` | Create DB index on this field |
| `enum` | `array<string>` | Restrict values to this list |
| `default` | `any` | Default value. Six reserved keyword values make the DB layer fill the field itself — see [auto-written audit fields](#auto-written-audit-fields-default-keywords) |
| `minLength` / `maxLength` | `number` | String length constraints (used in validator) |
| `minimum` / `maximum` | `number` | Number constraints (used in validator) |
| `description` | `string` | OpenAPI description |
| `example` | `any` | OpenAPI example value |
| `x-format` | `string` | VEX format hint. See below. |
| `x-vexData` | `string` | VEX special role. See below. |
| `x-foreignKey` | `object` | Foreign-key join config. See below. |
| `x-hidden` | `boolean` | Exclude field from API response |

### `x-format` values

| Value | Description |
| --- | --- |
| `Primary` | Marks field as primary key (`_id`). Auto-indexed. |
| `PrimaryUUID` | Primary key stored as a UUID column (SQL: `uuid`) |
| `UUID` | UUID string field (SQL: `uuid`) |
| `ObjectId` | MongoDB ObjectId (mongo mode) |
| `UnixTimestamp` | Integer epoch **seconds** (SQL: `bigint`) |
| `Timestamp` | ISO-8601 datetime (SQL: `timestamptz`, mapped back to an ISO string) |
| `Binary` | Binary payload (SQL: `bytea`). The API reads and writes a **base64 string**. |
| `enum` | Enum field — pair with `enum` array |

#### Binary fields (`x-format: "Binary"`)

```jsonc
"data": { "type": "string", "x-format": "Binary", "description": "base64-encoded payload" }
```

The column is `bytea`; the entity property and the generated API types stay `string`. A TypeORM
transformer converts `string → Buffer` on write and `Buffer → base64 string` on read, so JSON
responses and request bodies always carry base64 text. Requirements:

- `type` must be `string` — any other type is rejected at generation time.
- The transformer does not validate the text, and the generator emits no `pattern` check; `Buffer.from(v, "base64")` ignores invalid characters. Validate base64 in the client, or in a hand-written check.
- `maxLength` has no effect on a binary column — the delivered size is checked by the app, not the generator.
- Set `express.json({ limit })` in the app when uploads exceed the 100 kB body-parser default.
- In mongo mode the field is a plain `String` column holding the same base64 text.

### `x-vexData` values

| Value | Description |
| --- | --- |
| `role` | Marks this field as the RBAC role field. Required for role-based access control to work. |
| `userId` | Marks the field that holds the identity value. Declare it **exactly once**, on the account schema (`User._id`) — every `onXXUserId` audit field is filled from it. |
| `softDelete` | Marks the boolean field carrying this document's soft-delete state. **At most one per document.** The repository then hides rows whose marker is set, and the field is removed from generated request bodies. Requires `{ "type": "boolean", "default": false }` and must be `required`, which yields a `boolean NOT NULL DEFAULT false` column. Full reference: [`docs/features/accountDeletion.md`](features/accountDeletion.md). |

```jsonc
"deleted": { "type": "boolean", "default": false, "x-vexData": "softDelete" }
// and list it in the root "required" array
```

A nullable marker would break the hide-filter (`marker IS NOT TRUE` drops NULL rows), so generation
rejects it. There is no separate `deletedAt` / `deletedBy`: the existing `updatedAt` / `updatedBy`
audit fields record who deleted the row and when.

---

## Auto-written audit fields (`default` keywords)

A field whose `default` is one of the reserved keywords below is owned by the DB layer: the
repository adapter strips any client-supplied value and writes the correct one per write phase.
Works for both `sql` and `mongo` targets. Full reference:
[`docs/features/auditFields.md`](features/auditFields.md).

| `default` keyword | field declaration | written on |
| --- | --- | --- |
| `onCreateTimestamp` | `{ "type": "string", "x-format": "Timestamp" }` | create only |
| `onCreateUnixTimestamp` | `{ "type": "integer", "x-format": "UnixTimestamp" }` | create only |
| `onUpdateTimestamp` | `{ "type": "string", "x-format": "Timestamp" }` | update / replace only |
| `onUpdateUnixTimestamp` | `{ "type": "integer", "x-format": "UnixTimestamp" }` | update / replace only |
| `onCreateUserId` | `{ "type": "string", "x-format": "UUID" }` | create only |
| `onUpdateUserId` | `{ "type": "string", "x-format": "UUID" }` | update / replace only |

```jsonc
"createdAt": { "type": "string",  "x-format": "Timestamp", "default": "onCreateTimestamp" },
"createdBy": { "type": "string",  "x-format": "UUID",      "default": "onCreateUserId" },
"updatedAt": { "type": "string",  "x-format": "Timestamp", "default": "onUpdateTimestamp" },
"updatedBy": { "type": "string",  "x-format": "UUID",      "default": "onUpdateUserId" }
```

Generation fails early on a contradiction: an unknown `x-vexData` value, an `onXXUserId` field whose
column type differs from the tagged identity field, a mismatched timestamp keyword, a missing identity
field, an audit field marked `required`, or a malformed soft-delete marker.

Declaring a keyword also removes the field from the **request body**: the generator emits
`export type Payload{Doc} = Omit<{Doc}, "createdAt" | … >;` into `src/system/_types/{Doc}.gen.ts` and the
controllers use it, so the OpenAPI request schema only advertises what a client may actually send.
Because tsoa runs with `throw-on-extras`, a request still carrying such a field gets `400`.

---

## Foreign keys (`x-foreignKey`)

Enables API-level joining between resources via `join` query param.

```jsonc
"userId": {
    "type": "string",
    "x-foreignKey": {
        "schemaName": "User",       // documentName of target schema
        "fieldName": "_id",         // field on target to match against
        "relationType": "many-to-one" // one-to-one | many-to-one. !!! NO "one-to-many" AT HERE !!!
    }
}
```

### `relationType` options

| Value | Description |
| --- | --- |
| `one-to-one` | Single document join |
| `many-to-one` | Many local docs → one target doc |

### Query params for joins (GET requests)

| Param | Type | Description |
| --- | --- | --- |
| `join` | `array<string>` (query string) | Local field names to join, e.g. `join=["userId"]` |
| `select` | `array<string>` (query string) | Fields to return from joined document. Empty = all. |

Example: `GET /userContact?join=["userId"]&select=["name","email"]`

---

## System fields

| Field | Notes |
| --- | --- |
| `_id` | Define with `"x-format": "Primary"` and `"index": true`. Generator uses it as the document primary key. |

---

## Full example

```jsonc
{
    "type": "object",
    "x-documentConfig": {
        "documentName": "UserContact",
        "methods": ["get", "getList", "post", "put", "patch", "delete"],
        "uniqueIndex": [["userId", "phoneNo"]]
    },
    "properties": {
        "_id": {
            "type": "string",
            "x-format": "Primary",
            "index": true
        },
        "userId": {
            "type": "string",
            "x-format": "UUID",
            "required": true,
            "x-foreignKey": {
                "schemaName": "User",
                "fieldName": "_id",
                "relationType": "one-to-one"
            },
        },
        "phoneNo": {
            "type": "string",
            "index": true
        },
        "isActive": {
            "type": "boolean",
            "default": true
        }
    },
    "additionalProperties": false,
    "required": ["userId"]
}
```
