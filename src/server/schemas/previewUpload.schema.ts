import { z } from "zod";
import { absolutePath } from "./upload.schema.js";

export const PreviewUploadSchema = z.object({
  projectPath: absolutePath.describe(
    "Absolute project directory inside the server's configured METACALL_WORKSPACE_ROOT. Selected files, runners and generated MetaCall JSONs are inspected without uploading."
  )
});
