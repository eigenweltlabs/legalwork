const fs = require("node:fs");

// Windows updates download only the blocks of the installer that changed
// (blockmap). The installer compresses app.asar in independent LZMA2 blocks
// of 4 MiB counted from the start of the file. app.asar starts with its
// header, so a release that changes the header by even one byte shifts every
// file behind it — the dependencies included, though they did not change —
// and the whole 59 MB compressed archive is downloaded again.
//
// Starting the file data on a block boundary keeps unchanged dependencies on
// unchanged block contents: if the header grows across a boundary the data
// moves by whole blocks, which the blockmap still recognises.
//
// How: the header is a Chromium pickle that holds the JSON header string. The
// pickle's payload may extend past the string; readers (Electron, and
// @electron/asar) read the string and start the file data after the pickle.
// Padding the payload with zeros therefore moves the data without changing
// the header string, so the ASAR integrity hash in the executable (a hash of
// that string) stays valid and no file offset changes.
const ASAR_DATA_ALIGNMENT = 4 * 1024 * 1024;

function readUInt32(fd, position) {
  const buffer = Buffer.alloc(4);
  if (fs.readSync(fd, buffer, 0, 4, position) !== 4) throw new Error("Truncated ASAR header");
  return buffer.readUInt32LE(0);
}

function asarLayout(file) {
  const fd = fs.openSync(file, "r");
  try {
    const sizePickle = readUInt32(fd, 0);
    const headerPickleSize = readUInt32(fd, 4);
    const headerPayloadSize = readUInt32(fd, 8);
    const stringSize = readUInt32(fd, 12);
    if (sizePickle !== 4) throw new Error("Unexpected ASAR size pickle");
    if (headerPayloadSize + 4 !== headerPickleSize) throw new Error("Unexpected ASAR header pickle");
    if (stringSize + 4 > headerPayloadSize) throw new Error("ASAR header string exceeds its pickle");
    return { headerPickleSize, headerPayloadSize, stringSize, dataStart: 8 + headerPickleSize, size: fs.fstatSync(fd).size };
  } finally {
    fs.closeSync(fd);
  }
}

function alignAsarData(file, alignment = ASAR_DATA_ALIGNMENT) {
  if (!Number.isInteger(alignment) || alignment <= 0 || alignment % 4 !== 0) throw new Error("Alignment must be a positive multiple of 4");
  const layout = asarLayout(file);
  const dataStart = Math.ceil(layout.dataStart / alignment) * alignment;
  const padding = dataStart - layout.dataStart;
  if (padding === 0) return { ...layout, padding };
  if (layout.dataStart % 4 !== 0) throw new Error("ASAR header is not 4-byte aligned");
  const temporary = `${file}.align-${process.pid}`;
  const input = fs.openSync(file, "r");
  const output = fs.openSync(temporary, "w");
  try {
    const head = Buffer.alloc(12);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(layout.headerPickleSize + padding, 4);
    head.writeUInt32LE(layout.headerPayloadSize + padding, 8);
    fs.writeSync(output, head);
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    const copy = (from, to) => {
      for (let position = from; position < to;) {
        const read = fs.readSync(input, chunk, 0, Math.min(chunk.length, to - position), position);
        if (read <= 0) throw new Error("Unexpected end of ASAR archive");
        fs.writeSync(output, chunk, 0, read);
        position += read;
      }
    };
    // Header string length, string and its alignment bytes, unchanged.
    copy(12, layout.dataStart);
    fs.writeSync(output, Buffer.alloc(padding));
    copy(layout.dataStart, layout.size);
  } catch (error) {
    fs.closeSync(output);
    fs.rmSync(temporary, { force: true });
    throw error;
  } finally {
    fs.closeSync(input);
  }
  fs.closeSync(output);
  fs.renameSync(temporary, file);
  return { ...asarLayout(file), padding };
}

module.exports = { ASAR_DATA_ALIGNMENT, alignAsarData, asarLayout };
