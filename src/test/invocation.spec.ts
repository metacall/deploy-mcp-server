import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import https from "node:https";
import type { MCPToolDefinition } from "../server/types.js";

const deployments = [
  { prefix: "other-prefix", suffix: "other-suffix", version: "v1" },
  {
    prefix: "test-prefix", suffix: "test-suffix", version: "v3",
    status: "ready", ports: [],
    packages: {
      node: [{
        name: "index.js",
        scope: {
          name: "index.js", classes: [], objects: [],
          funcs: [{
            name: "subtract", async: false,
            signature: {
              ret: { type: { name: "", id: 14 } },
              args: ["left", "right"].map(name => ({ name, type: { name: "", id: 14 } }))
            }
          }, {
            name: "later", async: true,
            signature: {
              ret: { type: { name: "", id: 14 } },
              args: [{ name: "value", type: { name: "", id: 14 } }]
            }
          }]
        }
      }]
    }
  }
];

describe("Unit Invocation", () => {
  const requests: { url: string; method: string; body?: BodyInit | null }[] = [];
  const originalFetch = globalThis.fetch;
  const originalRequest = https.request;
  const originalToken = process.env.METACALL_TOKEN;
  const originalBaseURL = process.env.METACALL_BASE_URL;
  let tools: MCPToolDefinition[];
  let invocationStatus: number;

  const execute = (name: string, args: Record<string, unknown>) =>
    tools.find(tool => tool.name === name)!.execute(args);

  before(async () => {
    process.env.METACALL_TOKEN = "invocation-token";
    process.env.METACALL_BASE_URL = "https://dashboard.metacall.io";
    ({ tools } = await import("../server/handlers/index.js"));
  });

  beforeEach(() => {
    requests.length = 0;
    invocationStatus = 200;

    // Keep legacy axios regressions offline too; protocol uses fetch.
    https.request = () => { throw new Error("Unexpected raw HTTPS request"); };
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", body: init?.body });
      strictEqual(new Headers(init?.headers).get("Authorization"), "jwt invocation-token");

      if (url === "https://dashboard.metacall.io/api/inspect") {
        return Response.json(deployments);
      }

      if (url === "https://dashboard.metacall.io/api/deploy/logs") {
        return new Response("log line");
      }

      if (url === "https://dashboard.metacall.io/api/deploy/availablejoblogs") {
        return Response.json(["source"]);
      }

      if (url === "https://dashboard.metacall.io/api/deploy/delete") {
        return Response.json("deleted");
      }

      if ([
        "https://v3-test-suffix-test-prefix.api.metacall.io/call/subtract",
        "https://v3-test-suffix-test-prefix.api.metacall.io/await/subtract"
      ].includes(url)) {
        strictEqual(new Headers(init?.headers).get("Content-Type"), "application/json");
        return Response.json(invocationStatus === 200 ? { value: 5 } : { token: "private-data" }, {
          status: invocationStatus,
          statusText: invocationStatus === 200 ? "OK" : "Bad Gateway"
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    https.request = originalRequest;
  });

  after(() => {
    if (originalToken === undefined) delete process.env.METACALL_TOKEN;
    else process.env.METACALL_TOKEN = originalToken;
    if (originalBaseURL === undefined) delete process.env.METACALL_BASE_URL;
    else process.env.METACALL_BASE_URL = originalBaseURL;
  });

  for (const name of ["call", "await"]) {
    it(`${name} protocol invocation`, async () => {
      for (const args of [{ right: 2, left: 7 }, undefined]) {
        requests.length = 0;
        const result = await execute(name, {
          suffix: "test-suffix",
          function: "subtract",
          ...(args === undefined ? {} : { args })
        });

        deepStrictEqual(result, {
          deployment: "test-suffix",
          function: "subtract",
          invocationType: name,
          version: "v3",
          result: { value: 5 }
        });
        deepStrictEqual(requests, [
          { url: "https://dashboard.metacall.io/api/inspect", method: "GET", body: undefined },
          {
            url: `https://v3-test-suffix-test-prefix.api.metacall.io/${name}/subtract`,
            method: "POST",
            body: args === undefined ? "{}" : '{"right":2,"left":7}'
          }
        ]);

        requests.length = 0;
        deepStrictEqual(await execute(name, { function: "subtract", args }), result);
        deepStrictEqual(requests, [{
          url: `https://v3-test-suffix-test-prefix.api.metacall.io/${name}/subtract`,
          method: "POST",
          body: args === undefined ? "{}" : '{"right":2,"left":7}'
        }]);
      }
    });
  }

  for (const name of ["call", "await"]) {
    it(`failed ${name} with an explicit suffix preserves the active deployment`, async () => {
      await execute("inspectByName", { suffix: "other-suffix" });
      invocationStatus = 502;

      await rejects(
        execute(name, { suffix: "test-suffix", function: "subtract" }),
        /Bad Gateway/
      );

      const { getContext } = await import("../context.js");
      strictEqual(getContext().activeDeployment?.suffix, "other-suffix");
    });
  }

  for (const name of ["call", "await"]) {
    it(`completed ${name} does not reselect a deployment deleted during invocation`, async () => {
      await execute("inspectByName", { suffix: "test-suffix" });

      let signalStarted!: () => void;
      const started = new Promise<void>(resolve => { signalStarted = resolve; });
      let releaseResponse!: () => void;
      const responseReady = new Promise<void>(resolve => { releaseResponse = resolve; });
      const fetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const response = await fetch(input, init);
        if (String(input).endsWith(`/${name}/subtract`)) {
          signalStarted();
          await responseReady;
        }
        return response;
      };

      const invocation = execute(name, { suffix: "test-suffix", function: "subtract" });
      try {
        await Promise.race([started, invocation]);
        await execute("deployDelete", { suffix: "test-suffix", version: "v3" });
      } finally {
        releaseResponse();
      }
      strictEqual((await invocation).deployment, "test-suffix");
      await rejects(execute(name, { function: "subtract" }), /No active deployment/);
    });
  }

  it("missing deployment", async () => {
    for (const name of ["call", "await"]) {
      requests.length = 0;
      await rejects(execute(name, { suffix: "missing", function: "subtract" }), (error: Error) => {
        deepStrictEqual(JSON.parse(error.message), {
          type: "RuntimeError",
          message: "Deployment with suffix 'missing' not found"
        });
        return true;
      });
      deepStrictEqual(requests, [
        { url: "https://dashboard.metacall.io/api/inspect", method: "GET", body: undefined }
      ]);
    }
  });

  it("function catalog", async () => {
    await execute("inspectByName", { suffix: "test-suffix" });
    const { getContext } = await import("../context.js");
    deepStrictEqual(getContext(), {
      target: "cloud",
      activeDeployment: {
        prefix: "test-prefix", suffix: "test-suffix", version: "v3",
        functions: [
          { name: "subtract", async: false, args: ["left", "right"] },
          { name: "later", async: true, args: ["value"] }
        ]
      }
    });
  });

  it("cloud delete version", async () => {
    await execute("inspectByName", { suffix: "test-suffix" });
    await execute("deployDelete", { suffix: "test-suffix", version: "v1" });
    strictEqual((await execute("await", { function: "subtract" })).deployment, "test-suffix");

    await execute("deployDelete", { suffix: "test-suffix", version: "v3" });
    await rejects(execute("await", { function: "subtract" }), /No active deployment/);
  });

  it("logs without container lists the available containers", async () => {
    deepStrictEqual(await execute("logs", { suffix: "test-suffix" }), {
      deployment: "test-suffix",
      containers: ["deploy", "source"]
    });
    deepStrictEqual(requests, [{
      url: "https://dashboard.metacall.io/api/deploy/availablejoblogs",
      method: "POST",
      body: JSON.stringify({ suffix: "test-suffix" })
    }]);
  });

  for (const [container, type] of [["deploy", "deploy"], ["source", "job"]]) {
    it(`logs container ${container} reads ${type} logs`, async () => {
      strictEqual((await execute("logs", { suffix: "test-suffix", container })).type, type);
      deepStrictEqual(requests.map(request => request.url), [
        "https://dashboard.metacall.io/api/inspect",
        "https://dashboard.metacall.io/api/deploy/logs"
      ]);
      strictEqual(JSON.parse(String(requests[1].body)).type, type);
    });
  }

  it("logs prefix and suffix ordering", async () => {
    deepStrictEqual(await execute("logs", { suffix: "test-suffix", container: "source" }), {
      deployment: "test-suffix",
      container: "source",
      type: "job",
      version: "v3",
      logs: "log line"
    });
    deepStrictEqual(requests[1], {
      url: "https://dashboard.metacall.io/api/deploy/logs",
      method: "POST",
      body: JSON.stringify({
        container: "source",
        type: "job",
        prefix: "test-prefix",
        suffix: "test-suffix",
        version: "v3"
      })
    });
  });

  it("invocation protocol error", async () => {
    invocationStatus = 502;
    for (const name of ["call", "await"]) {
      await rejects(execute(name, { suffix: "test-suffix", function: "subtract" }), (error: Error) => {
        deepStrictEqual(JSON.parse(error.message), {
          type: "ProtocolError",
          message: `Request to https://v3-test-suffix-test-prefix.api.metacall.io/${name}/subtract failed: Bad Gateway.`,
          status: 502
        });
        return true;
      });
    }
  });
});
