import type { Deployment } from "@metacall/protocol";
import { api, local } from "./protocol/client.js";

type FunctionContext = {
  name: string;
  async: boolean;
  args: string[];
};

type ActiveDeployment = Pick<Deployment, "prefix" | "suffix" | "version"> & {
  functions: FunctionContext[];
};

// One stdio process owns one session. Retain only identity and signatures.
let activeDeployment: ActiveDeployment | undefined;
const pendingSelections = new Set<ActiveDeployment>();

export function getContext(): { target: "local" | "cloud"; activeDeployment?: ActiveDeployment } {
  return { target: local ? "local" : "cloud", activeDeployment };
}

function deploymentContext(deployment: Deployment): ActiveDeployment {
  return {
    prefix: deployment.prefix,
    suffix: deployment.suffix,
    version: deployment.version,
    // Inspection has no reliable marker distinguishing runtime and user packages.
    functions: Object.values(deployment.packages ?? {}).flatMap(handles =>
      handles.flatMap(({ scope }) => scope.funcs.map(({ name, async, signature }) => ({
        name, async, args: signature.args.map(arg => arg.name)
      })))
    )
  };
}

export function setActiveDeployment(deployment: Deployment): void {
  activeDeployment = deploymentContext(deployment);
}

export async function withDeployment<T>(
  suffix: string | undefined,
  invoke: (deployment: ActiveDeployment) => Promise<T>
): Promise<T> {
  if (suffix === undefined) {
    if (!activeDeployment) {
      throw new Error("No active deployment. Provide a suffix or deploy/inspectByName a deployment first.");
    }
    return invoke(activeDeployment);
  }

  const deployment = deploymentContext(await api.inspectByName(suffix));
  pendingSelections.add(deployment);
  try {
    const result = await invoke(deployment);
    if (pendingSelections.has(deployment)) {
      activeDeployment = deployment;
    }
    return result;
  } finally {
    pendingSelections.delete(deployment);
  }
}

export function clearActiveDeployment(prefix: string, suffix: string, version: string): void {
  // Local FaaS deletes by suffix alone; cloud requests identify a version too.
  const matches = (deployment: ActiveDeployment) => deployment.suffix === suffix && (local || (
    deployment.prefix === prefix && deployment.version === version
  ));
  if (activeDeployment && matches(activeDeployment)) {
    activeDeployment = undefined;
  }
  // An invocation started before deletion may still return a successful result.
  for (const deployment of pendingSelections) {
    if (matches(deployment)) {
      pendingSelections.delete(deployment);
    }
  }
}
