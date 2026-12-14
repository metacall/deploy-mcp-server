import { z } from "zod";
import { isAbsolute } from "node:path";

export const PreviewUploadSchema = z.object({
  projectPath: z
    .string()
    .min(1)
    .refine(isAbsolute, "Upload paths must be absolute.")
    .describe(
      "Absolute project directory inside the server's configured METACALL_WORKSPACE_ROOT. Selected files, runners and generated MetaCall JSONs are inspected without uploading."
    )
});
