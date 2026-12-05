// Node's test runner loads the app's TypeScript (Node strips the types) and resolves its
// imports the way Next does: "~/x" is src/x, and an import without an extension is x.ts.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const src = pathToFileURL(`${process.cwd()}/src/`).href;

registerHooks({
  resolve(specifier, context, next) {
    const target = specifier.startsWith("~/")
      ? src + specifier.slice(2)
      : specifier;
    try {
      return next(target, context);
    } catch (error) {
      if (
        error?.code !== "ERR_MODULE_NOT_FOUND" ||
        !/^[.~/]|^file:/.test(target)
      )
        throw error;
      return next(`${target}.ts`, context);
    }
  },
});
