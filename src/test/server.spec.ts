import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// The tools barrel intentionally leaves out "ready" (unavailable in the dashboard)
// and "invoke" (superseded by "call" and "await"), so neither must be advertised.
const expectedTools = [
  "validate",
  "deployEnabled",
  "refresh",
  "inspect",
  "inspectByName",
  "listSubscriptions",
  "previewUpload",
  "upload",
  "deploy",
  "add",
  "deployDelete",
  "branchList",
  "fileList",
  "listSubscriptionsDeploys",
  "call",
  "await",
  "logs"
];

function failureText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const [content] = result.content as { type: string; text: string }[];
  ok(content?.type === "text", "a tool failure must carry a text message");
  return content.text;
}

function promptText(result: Awaited<ReturnType<Client["getPrompt"]>>): string {
  ok(result.messages.length > 0, "prompt must contain guidance");
  ok(!JSON.stringify(result).includes("yeet"), "prompt must not expose credentials");
  return result.messages.map(({ content }) => {
    ok(content.type === "text", "prompt guidance must be text");
    return content.text;
  }).join("\n");
}

describe("Unit MCP Server", function () {
  this.timeout(60000);

  let client: Client;
  let tools: Tool[];

  before(async () => {
    client = new Client({ name: "metacall-mcp-server-test", version: "1.0.0" });

    // The server builds its protocol client at import time, so both variables must
    // be present, but initialization, discovery and prompts/get do not reach the API.
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          METACALL_TOKEN: "yeet",
          METACALL_BASE_URL: "https://dashboard.metacall.io"
        }
      })
    );

    ({ tools } = await client.listTools());
  });

  after(async () => {
    await client.close();
  });

  it("server identity", () => {
    deepStrictEqual(client.getServerVersion(), {
      name: "deploy-mcp-server",
      version: "1.0.1"
    });
  });

  it("capabilities", () => {
    deepStrictEqual(client.getServerCapabilities(), {
      tools: {},
      resources: {},
      prompts: {}
    });
  });

  it("tools/list active tools", () => {
    deepStrictEqual(
      tools.map((tool) => tool.name),
      expectedTools
    );
  });

  it("tools/list tool metadata", () => {
    for (const tool of tools) {
      ok(tool.description, `${tool.name} must be described`);
      strictEqual(tool.inputSchema.type, "object", tool.name);
    }
  });

  it("tools/list input schemas are self-contained", () => {
    for (const tool of tools) {
      // An internal $ref is not resolvable by every client, and draft-07 ignores
      // keywords beside it, which silently dropped the description of any argument
      // sharing a subschema with an earlier one.
      doesNotMatch(JSON.stringify(tool.inputSchema), /"\$ref"/, tool.name);
    }

    const upload = tools.find(tool => tool.name === "upload")?.inputSchema.properties as
      Record<string, { type?: string; description?: string }>;
    for (const name of ["projectPath", "zipPath"]) {
      strictEqual(upload[name].type, "string", name);
      match(upload[name].description ?? "", /METACALL_WORKSPACE_ROOT/, name);
    }
    match(upload.zipPath.description ?? "", /\.zip/);

    const preview = tools.find(tool => tool.name === "previewUpload")?.inputSchema.properties as
      Record<string, { type?: string; description?: string }>;
    strictEqual(preview.projectPath.type, "string");
    match(preview.projectPath.description ?? "", /METACALL_WORKSPACE_ROOT/);
  });

  it("tools/list annotates behaviour for every tool", () => {
    const annotations = new Map(tools.map(tool => [tool.name, tool.annotations ?? {}]));

    for (const [name, annotation] of annotations) {
      ok(annotation.title, `${name} must carry a display title`);
      strictEqual(annotation.openWorldHint, name !== "previewUpload", name);
      strictEqual(typeof annotation.readOnlyHint, "boolean", name);
    }

    for (const name of ["validate", "deployEnabled", "inspect", "inspectByName",
      "listSubscriptions", "listSubscriptionsDeploys", "previewUpload", "branchList", "fileList", "logs"]) {
      strictEqual(annotations.get(name)?.readOnlyHint, true, name);
    }
    for (const name of ["refresh", "upload", "deploy", "add", "deployDelete", "call", "await"]) {
      strictEqual(annotations.get(name)?.readOnlyHint, false, name);
    }

    // Deleting a deployment is irreversible; nothing else here destroys state, and
    // invocations run arbitrary user code so they leave the client's default in place.
    strictEqual(annotations.get("deployDelete")?.destructiveHint, true);
    for (const name of ["refresh", "upload", "deploy", "add"]) {
      strictEqual(annotations.get(name)?.destructiveHint, false, name);
    }
    for (const name of ["call", "await"]) {
      strictEqual(annotations.get(name)?.destructiveHint, undefined, name);
    }
  });

  it("tools/list deploy advertises the accepted plans", () => {
    const plan = (tools.find(tool => tool.name === "deploy")?.inputSchema.properties as
      Record<string, { enum?: string[] }>).plan;

    deepStrictEqual(plan.enum, ["Essential", "Standard", "Premium"]);
  });

  it("tools/list upload required arguments", () => {
    const upload = tools.find((tool) => tool.name === "upload");

    // The "exactly one of projectPath, zipPath or zipBase64" refinement is a Zod effect
    // and does not survive the JSON Schema conversion, so clients only see "name" required.
    deepStrictEqual(upload?.inputSchema.required, ["name"]);
    strictEqual(Object.hasOwn(upload?.inputSchema.properties ?? {}, "dryRun"), false);
  });

  it("tools/list previewUpload required arguments", () => {
    const preview = tools.find((tool) => tool.name === "previewUpload");

    deepStrictEqual(preview?.inputSchema.required, ["projectPath"]);
    strictEqual(preview?.annotations?.readOnlyHint, true);
    strictEqual(preview?.annotations?.openWorldHint, false);
  });

  it("tools/list subscription counts describe entries rather than deployment usage", () => {
    const description = tools.find(tool => tool.name === "listSubscriptions")?.description ?? "";

    match(description, /subscription entries.*per plan/i);
    match(description, /usageCount/);
    match(description, /not.*deployment.*(?:usage|occupancy)/i);
    doesNotMatch(description, /deployments.*currently using|current plan usage/i);
  });

  it("tools/list deploy does not claim one deployment per plan type", () => {
    const description = tools.find(tool => tool.name === "deploy")?.description ?? "";

    match(description, /Essential.*Standard.*Premium/);
    doesNotMatch(description, /one deployment per|only allows|unused|already in use|it will fail/i);
  });

  it("resources/list", async () => {
    const { resources } = await client.listResources();
    deepStrictEqual(resources.map(({ uri }) => uri).sort(), [
      "metacall://context",
      "metacall://deployments"
    ]);
  });

  it("resources/templates/list", async () => {
    const { resourceTemplates } = await client.listResourceTemplates();
    deepStrictEqual(resourceTemplates.map(({ uriTemplate }) => uriTemplate), [
      "metacall://deployments/{suffix}"
    ]);
  });

  it("prompts/list", async () => {
    const { prompts } = await client.listPrompts();
    deepStrictEqual(prompts.map(({ name }) => name).sort(), ["deploy-project", "invoke-function"]);

    const deploy = prompts.find(({ name }) => name === "deploy-project");
    const invoke = prompts.find(({ name }) => name === "invoke-function");
    deepStrictEqual(deploy?.arguments?.map(({ name, required }) => ({ name, required: !!required })), [
      { name: "projectPath", required: true },
      { name: "name", required: true }
    ]);
    deepStrictEqual(invoke?.arguments?.map(({ name, required }) => ({ name, required: !!required })), [
      { name: "function", required: true },
      { name: "args", required: false },
      { name: "suffix", required: false }
    ]);
    const argsDescription = invoke?.arguments?.find(({ name }) => name === "args")?.description ?? "";
    match(argsDescription, /JSON/i);
    match(argsDescription, /text|string/i);
    for (const prompt of prompts) ok(prompt.description, `${prompt.name} must be described`);
  });

  it("deploy-project prompt", async () => {
    const projectPath = "/workspace/prompt-fixture";
    const name = "prompt-fixture-project";
    const text = promptText(await client.getPrompt({
      name: "deploy-project",
      arguments: { projectPath, name }
    }));

    ok(text.includes(projectPath));
    ok(text.includes(name));
    for (const keyword of ["upload", "projectPath", "deploy", "ready", "packageId"]) {
      ok(text.includes(keyword), `deployment guidance must mention ${keyword}`);
    }
  });

  for (const suffix of ["prompt-deployment", undefined]) {
    it(`invoke-function ${suffix ? "suffix" : "context"} prompt`, async () => {
      const args = '{"a":7,"b":3}';
      const text = promptText(await client.getPrompt({
        name: "invoke-function",
        arguments: { function: "subtract", args, ...(suffix ? { suffix } : {}) }
      }));

      ok(text.includes("subtract"));
      ok(text.includes(args), "guidance must preserve the explicit JSON arguments");
      match(text, /\bcall\b/);
      match(text, /\bawait\b/);
      match(text, /local[^.\n]*(?:unsupported|does not support|not supported)[^.\n]*await/i);
      if (suffix) {
        ok(text.includes(suffix));
        ok(text.includes("inspectByName"));
      } else {
        match(text, /active deployment/i);
        ok(text.includes("metacall://context"));
      }
    });
  }

  it("missing prompt argument", async () => {
    await rejects(client.getPrompt({ name: "deploy-project", arguments: { name: "fixture" } }), /projectPath/i);
    await rejects(client.getPrompt({ name: "deploy-project", arguments: { projectPath: "/workspace/fixture" } }), /name/i);
    await rejects(client.getPrompt({ name: "invoke-function", arguments: {} }), /function/i);
  });

  it("unknown prompt", async () => {
    await rejects(client.getPrompt({ name: "unknown-workflow" }), /unknown prompt|prompt.*not found/i);
  });

  it("invocation without context", async () => {
    for (const name of ["call", "await"]) {
      deepStrictEqual(tools.find(tool => tool.name === name)?.inputSchema.required, ["function"]);
      const result = await client.callTool({ name, arguments: { function: "subtract" } });

      // The failure has to reach the model to be actionable, so it arrives as a
      // result rather than as a JSON-RPC error the client keeps to itself.
      strictEqual(result.isError, true, name);
      match(failureText(result), /No active deployment.*suffix.*deploy.*inspect/i);
    }
  });

  it("a rejected argument is reported to the model, not as a protocol error", async () => {
    // Zod names the offending field; as a JSON-RPC error the model saw none of it.
    const result = await client.callTool({ name: "logs", arguments: {} });

    strictEqual(result.isError, true);
    match(failureText(result), /suffix/);
    match(failureText(result), /container/);
  });

  it("an unknown tool stays a protocol error", async () => {
    await rejects(client.callTool({ name: "nope", arguments: {} }), /unknown tool/i);
  });
});

describe("Local FaaS base URL", () => {
  it("rejects loopback IPs that protocol would route to MetaCall Cloud", async () => {
    const token = "loopback-secret-token";
    const requests: string[] = [];
    const backend = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.end();
    });
    await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
    const { port } = backend.address() as AddressInfo;

    try {
      for (const host of ["127.0.0.1", "[::1]"]) {
        const result = spawnSync(process.execPath, ["dist/index.js"], {
          encoding: "utf8",
          input: "",
          timeout: 10000,
          env: { ...process.env, METACALL_TOKEN: token, METACALL_BASE_URL: `http://${host}:${port}` }
        });
        notStrictEqual(result.status, 0, host);
        match(result.stderr, /METACALL_BASE_URL must use localhost/, host);
        ok(!result.stdout.includes(token) && !result.stderr.includes(token), `${host} must not expose the token`);
      }
      deepStrictEqual(requests, []);
    } finally {
      await new Promise<void>(resolve => backend.close(() => resolve()));
    }
  });

  it("rejects scheme-less or non-HTTP(S) base URLs at startup", () => {
    const token = "scheme-secret-token";
    for (const url of ["localhost:9100", "ftp://localhost:9100"]) {
      const result = spawnSync(process.execPath, ["dist/index.js"], {
        encoding: "utf8",
        input: "",
        timeout: 10000,
        env: { ...process.env, METACALL_TOKEN: token, METACALL_BASE_URL: url }
      });
      notStrictEqual(result.status, 0, url);
      match(result.stderr, /METACALL_BASE_URL must use http:\/\/ or https:\/\/ \(e\.g\. http:\/\/localhost:9100\)\./, url);
      ok(!result.stdout.includes(token) && !result.stderr.includes(token), `${url} must not expose the token`);
    }
  });

  it("accepts http and https localhost base URLs at startup", async () => {
    for (const url of ["http://localhost:9100", "https://localhost:9100"]) {
      const client = new Client({ name: "base-url-startup-test", version: "1.0.0" });
      try {
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: ["dist/index.js"],
            env: {
              METACALL_TOKEN: "local",
              METACALL_BASE_URL: url
            }
          })
        );
        const { contents } = await client.readResource({ uri: "metacall://context" });
        deepStrictEqual(JSON.parse((contents[0] as { text: string }).text), { target: "local" });
      } finally {
        await client.close();
      }
    }
  });
});
