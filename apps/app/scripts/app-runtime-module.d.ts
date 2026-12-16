// The virtual module scripts/app-runtime-plugin.ts serves. A script file on
// purpose: in a module file, `declare module` of an id that resolves to
// nothing is ignored. globals.d.ts references it.
declare module "virtual:legalwork-app-runtime" {
  const runtime: import("./app-runtime-plugin").AppRuntimeModule;
  export default runtime;
}
