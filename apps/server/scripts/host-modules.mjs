// Server modules that code outside the server bundle loads by path from the embedded server's dist folder:
// the desktop main process, its worker threads and its server utility process. Paths are relative to dist.
//
// scripts/bundle-server.ts makes each of them a bundle entry, so its dist file stays in the package as a
// re-export of the bundle (one module instance shared with the server). A module missing here is not
// packaged and the feature behind it fails silently (a caught import error). Modules whose source does
// not exist on this branch are skipped by the bundle step.
//
// Checked by apps/desktop/electron/packaged-server-deps.test.mjs (every by-path load in the desktop code is
// listed here) and apps/desktop/scripts/check-packaged-server-imports.mjs (every listed module is inside app.asar).
export const HOST_MODULES = [
  "embedded.js", // electron/runtime.mjs: the in-process server; embedded-server-path.mjs looks for it
  "legal-storage/native/mount.js", // electron/main.mjs: keep the OS location out of folder connections
  "host-process.js", // electron/server-process.mjs: the server in its own utility process
  "file-storage/oauth/vault.js", // electron/runtime.mjs credentialVault()
  "browser-passwords.js", // electron/runtime.mjs browserPasswords(), server-process-host.mjs
  "support-ticket.js", // electron/runtime.mjs startupSupport()
  "eigenwelt-connection-store.js", // electron/runtime.mjs startupRequestsAccount() (in-process server only)
  "word-addin.js", // electron/office-addin-manager.mjs; runtime.mjs locateServerDistDir() looks for it
  "desktop-release.js", // electron/runtime.mjs desktopReleaseChannels()
  "windows-native/index.js", // electron/windows-native.mjs loadWindowsNative()
  "windows-native/meeting-activity.js", // electron/audio/windows-meeting-probe.mjs (worker thread)
  "back-office/journal-worker.js",
];
