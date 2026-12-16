const fs = require("node:fs");
const path = require("node:path");

// sherpa-onnx's macOS packages carry ONNX Runtime twice: the versioned
// libonnxruntime.<version>.dylib and an unversioned copy (an npm symlink that
// packaging turns into a second file, 30-35 MB). sherpa-onnx.node and
// libsherpa-onnx-c-api.dylib link only the versioned name
// (@rpath/libonnxruntime.<version>.dylib, checked with otool -L), so ship it once.
function pruneSpeechRuntime(resources, platform) {
  if (platform !== "darwin") return [];
  const modules = path.join(resources, "app.asar.unpacked", "node_modules");
  if (!fs.existsSync(modules)) return [];
  const removed = [];
  for (const name of fs.readdirSync(modules)) {
    if (!name.startsWith("sherpa-onnx-darwin-")) continue;
    const directory = path.join(modules, name);
    const unversioned = path.join(directory, "libonnxruntime.dylib");
    if (!fs.existsSync(unversioned)) continue;
    const versioned = fs.readdirSync(directory).filter((file) => /^libonnxruntime\.\d+(\.\d+)*\.dylib$/.test(file));
    if (versioned.length !== 1) throw new Error(`Expected one versioned ONNX Runtime in ${name}, found ${versioned.length}`);
    if (fs.statSync(path.join(directory, versioned[0])).size !== fs.statSync(unversioned).size) {
      throw new Error(`${name}: libonnxruntime.dylib differs from ${versioned[0]}`);
    }
    fs.rmSync(unversioned);
    removed.push(path.join(name, "libonnxruntime.dylib"));
  }
  return removed;
}

module.exports = { pruneSpeechRuntime };
