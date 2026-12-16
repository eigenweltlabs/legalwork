// electron-builder collects the app's node_modules from `pnpm list --prod --json --depth Infinity`, run in
// apps/desktop. pnpm 11 lists every workspace project there and prints a package it already printed as a
// "deduped" stub without children; when the full entry sits in another project's tree, electron-builder 26
// cannot resolve the stub and leaves the package out of app.asar ("unresolved duplicate dependency
// references"). With a full workspace install this dropped debug, once, cross-spawn, mime-types and
// iconv-lite, so the packaged updater could not load. Listing only this package keeps every full entry inside
// the tree electron-builder walks, for a full and a filtered install alike. check-packaged-dependencies.mjs
// verifies the result on the packaged app.
function beforePack() {
  process.env.pnpm_config_filter = "@legalwork/desktop";
}

module.exports = beforePack;
module.exports.default = beforePack;
