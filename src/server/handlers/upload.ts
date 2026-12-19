import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { api } from "../../protocol/client.js";
import { createToolHandler } from "../toolFactory.js";
import { UploadSchema } from "../schemas/upload.schema.js";
import type { MCPToolDefinition } from "../types.js";
import { zip } from "../../utils/zip.js";
import { discoverProject } from "../../utils/package.js";
import { getWorkspaceRoot, workspacePath } from "../../utils/workspace.js";
import { assertUploadSize, bufferUpload, decodeZipBase64 } from "../../utils/uploadLimits.js";

//upload tool definition to upload a zip package to MetaCall Cloud before deploying.
export const uploadTool: MCPToolDefinition = {
  name: "upload",
  description:"Upload a package to MetaCall Cloud. Provide exactly one of:1) projectPath (absolute path to a local project directory, preferred: files, runners and MetaCall JSONs are detected and zipped automatically, so jsons and runners must be omitted)2) zipBase64 (if a zip file is already loaded)3) zipPath (absolute path to a zip file accessible by the MCP server,IMPORTANT PATH RULES:1)The path must be an ABSOLUTE path.2)The file or directory must exist and be accessible to the MCP server. 3)On Windows, escape backslashes or use forward slashes. Examples: Windows: C:\\Users\\username\\Desktop\\function.zip or C:/Users/username/Desktop/function.zip ,Linux / macOS: /home/user/function.zip",
  schema: UploadSchema,
  annotations: {
    title: "Upload package",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false
  },
  execute: createToolHandler(
    UploadSchema,
    async ({ name, projectPath, zipPath, zipBase64, jsons = [], runners = [] }) => {

      let bytes: Buffer;

      if (projectPath) {
        const { rootPath, files, runners: detectedRunners, generatedFiles } = await discoverProject(projectPath);
        runners = detectedRunners;
        bytes = await zip(rootPath, files, undefined, generatedFiles);
        jsons = [];
      }
      else if (zipPath) {
        const { path, stats } = await workspacePath(await getWorkspaceRoot(), zipPath, "file");
        if (extname(zipPath).toLowerCase() !== ".zip") throw new Error("zipPath must name a .zip file.");
        assertUploadSize(stats.size);
        bytes = await bufferUpload(createReadStream(path));
      } 
      else {
        bytes = decodeZipBase64(zipBase64!);
      }

      assertUploadSize(bytes.length);

      // FaaS rejects file parts whose MIME type is neither application/x-zip-compressed
      // nor application/zip, and api.upload only keeps it for a Blob, not a Readable.
      // Buffer is not a valid BlobPart, hence the view.
      const blob = new Blob([new Uint8Array(bytes)], {
        type: "application/x-zip-compressed"
      });

      const { id } = await api.upload(
        name,
        blob,
        jsons,
        runners
      );

      return {
        success: true,
        packageId: id
      };
    }
  )
};
