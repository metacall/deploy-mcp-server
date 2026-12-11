import { api, local, redactCredentials } from "../../protocol/client.js";
import { createToolHandler } from "../toolFactory.js";
import { LogsSchema } from "../schemas/logs.schema.js";
import type { MCPToolDefinition } from "../types.js";
import { LogType } from "@metacall/protocol";

// Protocol has no log pagination. Keep at most 64 KiB of UTF-8 text per MCP
// response (roughly 16k English tokens); this is a context budget, not a server limit.
const MAX_LOG_BYTES = 64 * 1024;

export const logsTool: MCPToolDefinition = {
  name: "logs",

  description:
    'Retrieve logs from a MetaCall deployment container. Use container "deploy" for what the running app printed (startup and request lines), or another container such as "source" for its build job log (image build, package download, unzip). If unsure which container to use, call it without container first to list the available ones. Use this tool when debugging a deployment or checking runtime output.',

  schema: LogsSchema,
  annotations: {
    title: "Read deployment logs",
    readOnlyHint: true
  },
  execute: createToolHandler(
    LogsSchema,
    async ({ suffix, container }) => {
      if (local) {
        throw new Error("Local FaaS does not support logs");
      }

      // Same choice as the official CLI: "deploy" plus one container per job.
      if (container === undefined) {
        return {
          deployment: suffix,
          containers: ["deploy", ...await api.availableJobLogs(suffix)]
        };
      }

      const type = container === "deploy" ? LogType.Deploy : LogType.Job;
      const deployment = await api.inspectByName(suffix);
      const prefix = deployment.prefix;
      const version = deployment.version;
      const rawLogs = await api.logs(
        container,
        type,
        prefix,
        suffix,
        version
      );
      const bytes = Buffer.from(redactCredentials(rawLogs));
      let end = Math.min(bytes.length, MAX_LOG_BYTES);
      // Do not cut a multibyte UTF-8 character in half.
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      return {
        deployment: suffix,
        container,
        type,
        version,
        logs: bytes.subarray(0, end).toString(),
        ...(bytes.length > MAX_LOG_BYTES ? { truncated: true, originalBytes: bytes.length } : {})
      };
    }
  )
};
