import { createReadStream, type ReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { ZipFile } from "yazl";
import { resolveProjectFiles } from "./workspace.js";
import { bufferUpload, MAX_UPLOAD_BYTES } from "./uploadLimits.js";

// Same layout as metacall/deploy: files come from protocol's generatePackage, already
// relative to the project root with POSIX separators, and are archived under that name.
export const zip = async (
  source: string,
  files: string[],
  maxBytes = MAX_UPLOAD_BYTES,
  generatedFiles: Record<string, string> = {}
): Promise<Buffer> => {
  const entries = await resolveProjectFiles(source, files, Object.keys(generatedFiles));

  const archive = new ZipFile();
  const output = archive.outputStream as Readable;
  const inputs = new Set<ReadStream>();
  archive.on("error", error => {
    for (const input of inputs) input.destroy();
    output.destroy(error);
  });

  try {
    for (const { name, path, stats } of entries) {
      archive.addReadStreamLazy(name, { size: stats.size, mtime: stats.mtime, mode: stats.mode }, callback => {
        const input = createReadStream(path);
        inputs.add(input);
        input.once("close", () => inputs.delete(input));
        input.on("error", error => archive.emit("error", error));
        callback(null, input);
      });
    }
    for (const [name, contents] of Object.entries(generatedFiles)) {
      archive.addBuffer(Buffer.from(contents), name);
    }
    archive.end();
    return await bufferUpload(output, maxBytes);
  } catch (error) {
    // Setup may throw before the async iterator subscribes to output errors.
    output.destroy();
    archive.emit("error", error);
    throw error;
  }
};
