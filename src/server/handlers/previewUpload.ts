import { discoverProject } from "../../utils/package.js";
import { resolveProjectFiles } from "../../utils/workspace.js";
import { PreviewUploadSchema } from "../schemas/previewUpload.schema.js";
import { createToolHandler } from "../toolFactory.js";
import type { MCPToolDefinition } from "../types.js";

// Preview a local project package without uploading it.
export const previewUploadTool: MCPToolDefinition = {
  name: "previewUpload",
  description:
    "Preview what upload with projectPath would package from a local project directory without creating a ZIP archive, modifying files or uploading anything. Returns selected project-relative files, detected dependency runners and generated MetaCall JSON filenames.",
  schema: PreviewUploadSchema,
  annotations: {
    title: "Preview package upload",
    readOnlyHint: true,
    openWorldHint: false
  },
  execute: createToolHandler(
    PreviewUploadSchema,
    async ({ projectPath }) => {
      const { rootPath, files, runners, generatedFiles } = await discoverProject(projectPath);
      const jsons = Object.keys(generatedFiles);
      await resolveProjectFiles(rootPath, files, jsons);

      return {
        files,
        runners,
        jsons
      };
    },
    { authenticate: false }
  )
};
