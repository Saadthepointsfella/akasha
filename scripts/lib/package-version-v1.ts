// Source mode reads the owned manifest; esbuild embeds the same value in bundles.
// No installed-runtime filesystem, cwd, Git or network dependency.
import packageManifest from "../../package.json";
export const PACKAGE_VERSION: string = packageManifest.version;
