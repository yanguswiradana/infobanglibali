export declare const scopeVariables: Readonly<
  Record<string, readonly string[]>
>;
export declare function selectLocalEnvironment(
  scope: string,
  parentEnvironment: Record<string, string | undefined>,
  localEnvironment: Record<string, string | undefined>,
): Record<string, string | undefined>;
export declare function assertAuthorizedScopeCommand(
  scope: string,
  command: string,
  args: string[],
): void;
