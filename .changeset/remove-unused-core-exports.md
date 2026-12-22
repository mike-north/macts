---
'@macts/core': minor
---

Breaking change: `@macts/core` no longer exports code that nothing in macts used.

Removed, with the replacement where there is one:

- The first SDK generator: `generateSdk`, `writeSdk`, `createGeneratorContext`, `generateTypes`, `generateSchemas`, `generateResourceClass`, `generateCollectionClass`, `generateApplicationClass`, and the per-type functions and types that went with them. Use `generateConsolidatedPackages` or `generateHttpClientSdk`. `propertyTypeToTs` stays.
- The app-connection and object-path helpers only that generator's output used: `connect`, `isAppRunning`, `activateApp`, `quitApp`, `getAppName`, `ObjectSpecifier`, and the value coercers such as `dateCoercer` and `createEnumCoercer`.
- `buildHierarchy` and the `Raw*` dictionary types.
- `toJsonSchema` and `toJsonSchemaWithDefinitions`, which did not support the zod 4 schemas macts uses and returned empty results. Use zod's own `z.toJSONSchema`.
- `InheritanceSchema` and the standardized type schemas such as `DateTypeSchema` and `RgbTypeSchema`, which no manifest used.

The package also drops its `fast-xml-parser`, `pluralize` and `zod-to-json-schema` dependencies.
