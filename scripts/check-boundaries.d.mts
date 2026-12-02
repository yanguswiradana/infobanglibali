export type PortalManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

export declare function inspectPortalFile(
  filePath: string,
  sourceText: string,
  workspaceRoot: string,
  sourceRoot?: string,
): string[];
export declare function inspectPortalManifest(
  manifest: PortalManifest,
): string[];
export declare function checkWorkspace(workspaceRoot: string): string[];
