import { z } from "zod";

export const LogsSchema = z.object({
  suffix: z
    .string()
    .describe(
      "Deployment suffix (usually the zip or repository name)."
    ),

  container: z
    .string()
    .optional()
    .describe(
      'Which logs to read. "deploy" is what the running app printed (startup and request lines); any other container (e.g. "source") is a build job log (image build, package download, unzip). Omit it to get the list of available containers.'
    )
});
