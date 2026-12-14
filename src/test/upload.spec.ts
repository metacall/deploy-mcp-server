import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deepStrictEqual, doesNotThrow, ok, rejects, strictEqual, throws } from "node:assert";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { ZipFile } from "yazl";
import type { MCPToolDefinition } from "../server/types.js";
import { zip } from "../utils/zip.js";
import { resolveProjectFiles } from "../utils/workspace.js";
import { assertUploadSize, bufferUpload, decodeZipBase64 } from "../utils/uploadLimits.js";

// Windows denies symbolic link creation without Developer Mode or administrator
// rights (EPERM). The symlink tests assert boundaries the code enforces on every
// platform, so skip only when the fixture itself cannot be created; every other
// failure is a real error and must fail the test. Directory junctions need no
// privileges on Windows, so directory fixtures use one instead of a real symlink
// and keep running there; only file-symlink fixtures are skipped.
const symlinkFixture = async (
  context: { skip(): void },
  target: string,
  path: string,
  type?: "dir" | "file"
) => {
  try {
    await symlink(target, path, process.platform === "win32" && type === "dir" ? "junction" : type);
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      // The skip must stay visible: the limitation is real, it just is not a
      // code failure. Echo the original error so it is never silently lost.
      process.stderr.write(
        `WARNING skipping symlink boundary test: Windows denied symlink creation (EPERM). ` +
        `Enable Developer Mode or run elevated for full coverage. Original error: ${error}\n`
      );
      context.skip();
      return;
    }
    throw error;
  }
};

describe("Upload filesystem boundary", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    METACALL_TOKEN: process.env.METACALL_TOKEN,
    METACALL_BASE_URL: process.env.METACALL_BASE_URL,
    METACALL_WORKSPACE_ROOT: process.env.METACALL_WORKSPACE_ROOT
  };
  let uploadTool: MCPToolDefinition;
  let temporary: string;
  let workspace: string;
  let outside: string;
  // Windows refuses to remove the current working directory, and its test temp
  // root and the checkout can live on different drives (so path.relative cannot
  // produce a relative path between them). Save and restore cwd around each test.
  let originalCwd: string;
  const uploads: FormData[] = [];

  const upload = (source: Record<string, unknown>) =>
    uploadTool.execute({ name: "fixture", ...source });

  const denied = async (source: Record<string, unknown>, error: RegExp) => {
    await rejects(upload(source), error);
    strictEqual(uploads.length, 0, "rejected input must not reach the FaaS API");
  };

  before(async () => {
    process.env.METACALL_TOKEN = "upload-test-token";
    process.env.METACALL_BASE_URL = "https://dashboard.metacall.io";
    ({ uploadTool } = await import("../server/handlers/upload.js"));
  });

  beforeEach(async () => {
    originalCwd = process.cwd();
    temporary = await mkdtemp(join(tmpdir(), "mcp-upload-"));
    workspace = join(temporary, "workspace");
    outside = join(temporary, "workspace-other");
    await mkdir(workspace);
    await mkdir(outside);
    process.env.METACALL_WORKSPACE_ROOT = workspace;
    uploads.length = 0;
    globalThis.fetch = async (_input, init) => {
      uploads.push(init!.body as FormData);
      return Response.json({ id: "fixture" });
    };
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    // Restore cwd first: Windows cannot delete the directory it is currently in.
    process.chdir(originalCwd);
    await rm(temporary, { recursive: true, force: true });
  });

  after(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("requires an explicit workspace for local paths", async () => {
    await writeFile(join(workspace, "index.js"), "exports.value = 1;");
    delete process.env.METACALL_WORKSPACE_ROOT;
    await denied({ projectPath: workspace }, /METACALL_WORKSPACE_ROOT/);
  });

  it("rejects a relative workspace setting", async () => {
    await writeFile(join(workspace, "app.zip"), "PK");
    // chdir into the temp tree so the workspace path is relative on the same
    // drive; path.relative across Windows drives yields an absolute path.
    process.chdir(temporary);
    process.env.METACALL_WORKSPACE_ROOT = "workspace";
    await denied({ zipPath: join(workspace, "app.zip") }, /workspace.*absolute|METACALL_WORKSPACE_ROOT.*absolute/i);
  });

  it("rejects relative upload paths", async () => {
    await writeFile(join(workspace, "app.zip"), "PK");
    process.chdir(temporary);
    await denied({ zipPath: join("workspace", "app.zip") }, /absolute/i);
  });

  it("rejects projects outside the workspace", async () => {
    await writeFile(join(outside, "index.js"), "exports.value = 1;");
    await denied({ projectPath: outside }, /outside.*workspace/i);
    await denied({ projectPath: `${workspace}/../workspace-other` }, /outside.*workspace/i);
  });

  it("rejects sibling-prefix and traversal zip paths", async () => {
    await writeFile(join(outside, "app.zip"), "PK");
    await denied({ zipPath: join(outside, "app.zip") }, /outside.*workspace/i);
    await denied({ zipPath: `${workspace}/../workspace-other/app.zip` }, /outside.*workspace/i);
  });

  it("rejects a zip symlink to an external file", async function () {
    await writeFile(join(outside, "app.zip"), "PK");
    await symlinkFixture(this, join(outside, "app.zip"), join(workspace, "app.zip"));
    await denied({ zipPath: join(workspace, "app.zip") }, /outside.*workspace/i);
  });

  it("rejects a project symlink to an external directory", async function () {
    await writeFile(join(outside, "index.js"), "exports.value = 1;");
    await symlinkFixture(this, outside, join(workspace, "linked"), "dir");
    await denied({ projectPath: join(workspace, "linked") }, /outside.*workspace/i);
  });

  it("checks discovered files behind directory symlinks", async function () {
    await writeFile(join(outside, "index.js"), "exports.value = 1;");
    await symlinkFixture(this, outside, join(workspace, "linked"), "dir");
    await denied({ projectPath: workspace }, /outside.*workspace/i);
  });

  it("checks discovered file symlinks", async function () {
    await writeFile(join(outside, "index.js"), "exports.value = 1;");
    await symlinkFixture(this, join(outside, "index.js"), join(workspace, "index.js"));
    await denied({ projectPath: workspace }, /outside.*workspace/i);
  });

  it("requires zipPath to name a regular .zip file", async () => {
    await writeFile(join(workspace, "secret.txt"), "private fixture");
    await denied({ zipPath: join(workspace, "secret.txt") }, /\.zip/i);
    await mkdir(join(workspace, "directory.zip"));
    await denied({ zipPath: join(workspace, "directory.zip") }, /regular file/i);
  });

  it("rejects an oversized zip from metadata before reading it", async () => {
    const path = join(workspace, "large.zip");
    await writeFile(path, "");
    // Sparse metadata exercises the real stat boundary without allocating the payload.
    await truncate(path, 150_000_001);
    await denied({ zipPath: path }, /upload.*limit|upload.*exceed/i);
  });

  it("keeps original archive names for contained symlinks and honors .gitignore", async function () {
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "index.js"), "exports.value = 1;");
    await symlinkFixture(this, join(workspace, "src", "index.js"), join(workspace, "alias.js"));
    await writeFile(join(workspace, ".gitignore"), "ignored.txt\n");
    await writeFile(join(workspace, "ignored.txt"), "ignored fixture");
    await writeFile(join(workspace, ".env"), "EXAMPLE=fixture\n");
    await upload({ projectPath: workspace });
    const bytes = Buffer.from(await (uploads[0].get("raw") as Blob).arrayBuffer());
    const end = bytes.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
    const names: string[] = [];
    let entry = bytes.readUInt32LE(end + 16);
    for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
      const length = bytes.readUInt16LE(entry + 28);
      names.push(bytes.toString("utf8", entry + 46, entry + 46 + length));
      entry += 46 + length + bytes.readUInt16LE(entry + 30) + bytes.readUInt16LE(entry + 32);
    }
    deepStrictEqual(names.sort(), [".env", "alias.js", "metacall-node.json", "src/index.js"]);
  });

  it("allows base64 without filesystem configuration", async () => {
    delete process.env.METACALL_WORKSPACE_ROOT;
    deepStrictEqual(await upload({ zipBase64: "UEs=" }), { success: true, packageId: "fixture" });
    strictEqual(uploads.length, 1);
  });

  it("rejects malformed base64 instead of silently discarding characters", async () => {
    await denied({ zipBase64: "***" }, /base64/i);
  });

  it("stops buffering an archive when its byte ceiling is exceeded", async () => {
    await writeFile(join(workspace, "index.js"), "exports.value = 1;");
    await rejects(zip(workspace, ["index.js"], 20), /upload.*limit|upload.*exceed/i);
  });

  it("includes generated files in the archive byte ceiling", async () => {
    await writeFile(join(workspace, "index.js"), "exports.value = 1;");
    const original = await zip(workspace, ["index.js"]);
    await rejects(zip(workspace, ["index.js"], original.length, {
      "metacall-node.json": '{"language_id":"node","path":".","scripts":["index.js"]}'
    }), /upload.*limit|upload.*exceed/i);
  });

  it("rejects escaping or conflicting generated archive entries", async () => {
    await writeFile(join(workspace, "index.js"), "exports.value = 1;");
    for (const name of ["../metacall-node.json", join(outside, "metacall-node.json")]) {
      await rejects(zip(workspace, ["index.js"], undefined, { [name]: "{}" }), /Invalid project archive path/);
    }
    await rejects(zip(workspace, ["index.js"], undefined, { "index.js": "{}" }), /conflicts/);
  });

  it("closes opened sources when a later archive name is rejected", async function () {
    if (process.platform === "win32") this.skip();
    await writeFile(join(workspace, "index.js"), "exports.value = 1;");
    // Legal on POSIX, but yazl rejects this name as a drive path.
    await writeFile(join(workspace, "C:bad"), "fixture");
    const inputs: fs.ReadStream[] = [];
    const original = fs.createReadStream;
    fs.createReadStream = (path, options) => {
      const input = original(path, options);
      inputs.push(input);
      return input;
    };
    syncBuiltinESMExports();
    try {
      await rejects(zip(workspace, ["index.js", "C:bad"]), /absolute path/i);
      strictEqual(inputs.length, 1);
      strictEqual(inputs[0].destroyed, true, "the already-open source must be closed on setup failure");
    } finally {
      for (const input of inputs) input.destroy();
      fs.createReadStream = original;
      syncBuiltinESMExports();
    }
  });
});

describe("Upload byte limits", () => {
  it("accepts the ceiling and rejects the next byte", () => {
    doesNotThrow(() => assertUploadSize(150_000_000));
    throws(() => assertUploadSize(150_000_001), /limit/i);
  });

  it("checks base64 decoded size, padding and encoded length before allocation", () => {
    strictEqual(decodeZipBase64("UEs=", 2).toString(), "PK");
    strictEqual(decodeZipBase64("UEs", 2).toString(), "PK");
    throws(() => decodeZipBase64("UEs=", 1), /limit/i);
    throws(() => decodeZipBase64("AAAA", 2), /limit/i);
    throws(() => decodeZipBase64("AAAAAAAA", 2), /limit/i);
    for (const encoded of ["A", "AA=", "=AAA", "AA==AAAA", "AA A", "AA\nA"]) {
      throws(() => decodeZipBase64(encoded), /base64/i);
    }
  });

  it("closes the source when streamed bytes exceed the ceiling", async () => {
    const source = Readable.from([Buffer.from("PK"), Buffer.from("extra")]);
    await rejects(bufferUpload(source, 2), /limit/i);
    strictEqual(source.destroyed, true);
  });
});

describe("Preview upload", function () {
  this.timeout(15000);

  const originalFetch = globalThis.fetch;
  const originalEnv = {
    METACALL_TOKEN: process.env.METACALL_TOKEN,
    METACALL_BASE_URL: process.env.METACALL_BASE_URL,
    METACALL_WORKSPACE_ROOT: process.env.METACALL_WORKSPACE_ROOT
  };
  let previewUploadTool: MCPToolDefinition;
  let temporary: string;
  let workspace: string;
  let outside: string;
  let originalCwd: string;
  const requests: string[] = [];

  const createProject = async (root: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    }
    return root;
  };

  before(async () => {
    process.env.METACALL_TOKEN = "preview-test-token";
    process.env.METACALL_BASE_URL = "https://dashboard.metacall.io";
    ({ previewUploadTool } = await import("../server/handlers/previewUpload.js"));
  });

  beforeEach(async () => {
    originalCwd = process.cwd();
    temporary = await mkdtemp(join(tmpdir(), "mcp-preview-"));
    workspace = join(temporary, "workspace");
    outside = join(temporary, "workspace-other");
    await mkdir(workspace);
    await mkdir(outside);
    process.env.METACALL_WORKSPACE_ROOT = workspace;
    requests.length = 0;
    globalThis.fetch = async (input) => {
      requests.push(String(input));
      throw new Error(`Unexpected network request during previewUpload: ${String(input)}`);
    };
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    await rm(temporary, { recursive: true, force: true });
  });

  after(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("previews a Node.js project with no existing MetaCall JSON", async () => {
    const projectPath = await createProject(join(workspace, "node-proj"), {
      "package.json": '{"name":"node-proj","version":"1.0.0"}',
      "src/index.js": "module.exports = { add: (a, b) => a + b };"
    });
    const result = await previewUploadTool.execute({ projectPath });
    deepStrictEqual(
      { ...result, files: [...result.files].sort() },
      { files: ["package.json", "src/index.js"], runners: ["nodejs"], jsons: ["metacall-node.json"] }
    );
  });

  it("previews a Python project with no existing MetaCall JSON", async () => {
    const projectPath = await createProject(join(workspace, "py-proj"), {
      "requirements.txt": "requests\n",
      "src/index.py": "def add(a, b):\n\treturn a + b\n"
    });
    const result = await previewUploadTool.execute({ projectPath });
    deepStrictEqual(
      { ...result, files: [...result.files].sort() },
      { files: ["requirements.txt", "src/index.py"], runners: ["python"], jsons: ["metacall-py.json"] }
    );
  });

  it("previews a project with an existing metacall.json without generating another", async () => {
    const projectPath = await createProject(join(workspace, "existing-json"), {
      "index.py": "def add(a, b):\n\treturn a + b\n",
      "metacall.json": JSON.stringify({ language_id: "py", path: ".", scripts: ["index.py"] })
    });
    const result = await previewUploadTool.execute({ projectPath });
    deepStrictEqual(
      { ...result, files: [...result.files].sort() },
      { files: ["index.py", "metacall.json"], runners: [], jsons: [] }
    );
  });

  it("previews a project with an existing language-specific MetaCall JSON", async () => {
    const projectPath = await createProject(join(workspace, "lang-json"), {
      "index.js": "module.exports = { ok: () => true };",
      "package.json": "{}",
      "metacall-node.json": JSON.stringify({ language_id: "node", path: ".", scripts: ["index.js"] })
    });
    const result = await previewUploadTool.execute({ projectPath });
    deepStrictEqual(
      { ...result, files: [...result.files].sort() },
      { files: ["index.js", "metacall-node.json", "package.json"], runners: ["nodejs"], jsons: [] }
    );
  });

  it("respects .gitignore and keeps unignored .env files visible", async () => {
    const projectPath = await createProject(join(workspace, "gitignore-env"), {
      ".gitignore": "*.log\n",
      "debug.log": "ignored\n",
      ".env": "SECRET=fixture\n",
      "index.js": "exports.value = 1;\n"
    });
    const result = await previewUploadTool.execute({ projectPath });
    deepStrictEqual(
      { ...result, files: [...result.files].sort() },
      { files: [".env", "index.js"], runners: [], jsons: ["metacall-node.json"] }
    );
  });

  it("rejects empty projects and projects with no usable scripts or config", async () => {
    const emptyDir = join(workspace, "empty");
    await mkdir(emptyDir);
    await rejects(previewUploadTool.execute({ projectPath: emptyDir }), /empty/i);

    const noScripts = await createProject(join(workspace, "no-scripts"), {
      "README.txt": "plain text only"
    });
    await rejects(previewUploadTool.execute({ projectPath: noScripts }), /No metacall\.json found/i);
  });

  it("rejects invalid paths and projects outside the configured workspace", async () => {
    const filePath = join(workspace, "not-a-dir.js");
    await writeFile(filePath, "exports.value = 1;");
    await createProject(outside, { "index.js": "exports.value = 1;" });

    process.chdir(temporary);
    await rejects(previewUploadTool.execute({ projectPath: "workspace" }), /absolute/i);
    await rejects(previewUploadTool.execute({ projectPath: join(workspace, "missing") }), /ENOENT/);
    await rejects(previewUploadTool.execute({ projectPath: filePath }), /not a directory/i);
    await rejects(previewUploadTool.execute({ projectPath: outside }), /outside.*workspace/i);
    await rejects(previewUploadTool.execute({ projectPath: `${workspace}/../workspace-other` }), /outside.*workspace/i);
  });

  it("rejects directory and file symlinks or discovered paths escaping the workspace", async function () {
    await createProject(outside, { "index.js": "exports.value = 1;" });
    await symlinkFixture(this, outside, join(workspace, "linked"), "dir");
    await rejects(previewUploadTool.execute({ projectPath: join(workspace, "linked") }), /outside.*workspace/i);
    await rejects(previewUploadTool.execute({ projectPath: workspace }), /outside.*workspace/i);

    await rejects(resolveProjectFiles(workspace, ["../escape.js"]), /Invalid project archive path/);
    await rejects(resolveProjectFiles(workspace, [join(outside, "index.js")]), /Invalid project archive path/);
  });

  it("rejects file symlinks escaping the workspace", async function () {
    await createProject(outside, { "index.js": "exports.value = 1;" });
    await symlinkFixture(this, join(outside, "index.js"), join(workspace, "index.js"));
    await rejects(previewUploadTool.execute({ projectPath: workspace }), /outside.*workspace/i);
  });

  it("performs no archive creation, file reads, source writes, network requests, or auth refresh", async () => {
    const projectPath = await createProject(join(workspace, "readonly-check"), {
      "index.js": "exports.value = 1;\n",
      "package.json": '{"name":"readonly-check"}'
    });
    const beforeEntries = (await readdir(projectPath)).sort();
    const beforeIndex = await readFile(join(projectPath, "index.js"), "utf8");

    let zipCalls = 0;
    let streamReads = 0;
    const originalZipEnd = ZipFile.prototype.end;
    const originalAddStream = ZipFile.prototype.addReadStreamLazy;
    const originalCreateReadStream = fs.createReadStream;
    ZipFile.prototype.end = function (...args: Parameters<typeof originalZipEnd>) {
      zipCalls++;
      return originalZipEnd.apply(this, args);
    };
    ZipFile.prototype.addReadStreamLazy = function (this: ZipFile, ...args: unknown[]) {
      zipCalls++;
      return (originalAddStream as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof originalAddStream;
    fs.createReadStream = ((...args: Parameters<typeof originalCreateReadStream>) => {
      streamReads++;
      return originalCreateReadStream(...args);
    }) as typeof fs.createReadStream;
    syncBuiltinESMExports();

    try {
      const result = await previewUploadTool.execute({ projectPath });
      deepStrictEqual(result.jsons, ["metacall-node.json"]);
      strictEqual(zipCalls, 0);
      strictEqual(streamReads, 0);
      strictEqual(requests.length, 0);
      deepStrictEqual((await readdir(projectPath)).sort(), beforeEntries);
      strictEqual(await readFile(join(projectPath, "index.js"), "utf8"), beforeIndex);
    } finally {
      ZipFile.prototype.end = originalZipEnd;
      ZipFile.prototype.addReadStreamLazy = originalAddStream;
      fs.createReadStream = originalCreateReadStream;
      syncBuiltinESMExports();
    }

    // Verify end-to-end over MCP stdio that a near-expiry cloud token does not trigger refresh.
    const nearExpiryToken = [
      Buffer.from('{"alg":"HS256"}').toString("base64url"),
      Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 1800 })).toString("base64url"),
      "fixture"
    ].join(".");
    const serverRequests: string[] = [];
    const backend = createServer((req, res) => {
      serverRequests.push(req.url ?? "");
      res.writeHead(500).end();
    });
    await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
    const client = new Client({ name: "preview-readonly-test", version: "1.0.0" });

    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["--dns-result-order=ipv4first", "dist/index.js"],
          env: {
            METACALL_TOKEN: nearExpiryToken,
            METACALL_BASE_URL: `http://[::ffff:127.0.0.1]:${(backend.address() as AddressInfo).port}`,
            METACALL_WORKSPACE_ROOT: workspace
          }
        })
      );
      const beforeContext = await client.readResource({ uri: "metacall://context" });
      deepStrictEqual(JSON.parse((beforeContext.contents[0] as { text: string }).text), { target: "cloud" });

      const toolResult = await client.callTool({ name: "previewUpload", arguments: { projectPath } });
      ok(!toolResult.isError);
      const preview = JSON.parse((toolResult.content as { text: string }[])[0].text) as {
        files: string[];
        runners: string[];
        jsons: string[];
      };
      deepStrictEqual(
        { ...preview, files: [...preview.files].sort() },
        { files: ["index.js", "package.json"], runners: ["nodejs"], jsons: ["metacall-node.json"] }
      );

      const afterContext = await client.readResource({ uri: "metacall://context" });
      deepStrictEqual(JSON.parse((afterContext.contents[0] as { text: string }).text), { target: "cloud" });
      deepStrictEqual(serverRequests, []);
    } finally {
      await client.close();
      backend.closeAllConnections();
      await new Promise<void>((resolve, reject) => backend.close(err => (err ? reject(err) : resolve())));
    }
  });
});
