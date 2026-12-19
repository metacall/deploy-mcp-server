import {
  generateJsonsFromFiles,
  generatePackage,
  PackageError,
  type MetaCallJSON
} from "@metacall/protocol";
import { getWorkspaceRoot, workspacePath } from "./workspace.js";

export async function discoverProject(projectPath: string) {
  const { path: rootPath } = await workspacePath(await getWorkspaceRoot(), projectPath, "directory");
  const descriptor = await generatePackage(rootPath);

  let generatedJsons: MetaCallJSON[] = [];

  switch (descriptor.error) {
    case PackageError.Empty: {
      throw new Error(`The directory you specified (${rootPath}) is empty.`);
    }
    case PackageError.JsonNotFound: {
      // metacall/deploy asks which languages and scripts to load at this point. Without
      // a terminal every detected language is taken, except the "file" catch-all, which
      // matches any extension and would load the whole project as static files.
      generatedJsons = generateJsonsFromFiles(descriptor.files).filter(
        (json) => json.language_id !== "file"
      );

      if (generatedJsons.length === 0) {
        throw new Error(`No metacall.json found in ${rootPath} and no scripts to generate one from, add a metacall.json.`);
      }
      break;
    }
  }

  const generatedFiles = Object.fromEntries(generatedJsons.map(json => [
    `metacall-${json.language_id}.json`, JSON.stringify(json)
  ]));

  return {
    rootPath,
    files: descriptor.files,
    runners: descriptor.runners,
    generatedFiles
  };
}
