/**
 * Package name that generated bindings import from.
 *
 * The published npm package is `@ferdiunal/open-play-ts`; the source repository
 * calls itself `@open-play/sdk` internally. Generators default to the published
 * name so a generated file resolves in a project that only installed the
 * published package. This constant is the single place that name lives.
 */
export const PUBLISHED_PACKAGE_NAME = "@ferdiunal/open-play-ts";

/** Returns `name` after checking it is a valid npm package name (optionally scoped). */
export function assertPackageName(name: string): string {
  if (typeof name !== "string" || name.length > 214 || !/^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name)) {
    throw new Error("invalid package name");
  }
  return name;
}
