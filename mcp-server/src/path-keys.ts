// Guard for ids that become part of a Firebase path (security finding B5).
//
// Firebase drops empty path segments, so `concepts/${id}` with id "/" or ""
// is the whole `concepts` collection, and a delete on it is permanent.
// "a/b" reaches inside another record. A real Firebase key can never contain
// "/", ".", "#", "$", "[", "]" or control characters, so refusing them blocks
// nothing that exists.

const UNSAFE = /[\/.#$\[\]\u0000-\u001f\u007f]/;
const MAX_KEY_LENGTH = 768; // Firebase's own key limit, in bytes; chars is close enough here

export function isSafeKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_KEY_LENGTH &&
    value.trim() === value &&
    !UNSAFE.test(value)
  );
}

/** Throws unless `value` is a single, non-empty Firebase key. */
export function assertKey(value: unknown, what = "id"): string {
  if (!isSafeKey(value)) {
    throw new Error(`Refused ${what} ${JSON.stringify(value)}: not a valid record id`);
  }
  return value;
}

// Tool inputs that end up in a database path. Free-text fields that may hold
// "/" on purpose (refId as a file path, externalId, deployId) are not listed.
export const PATH_KEY_ARGS = new Set([
  "conceptId",
  "ideaId",
  "jobId",
  "docId",
  "sessionId",
  "appId",
  "projectId",
  "treeId",
  "forestId",
  "nodeId",
  "parentId",
  "newParentId",
  "targetNodeId",
  "parentIdeaId",
  "newIdeaId",
  "ideaOrigin",
  "activeIdeaId",
  "activeAppId",
  "skillName",
  "surfaceId",
  "nodeIds",
  "treeIds",
  "forestIds",
  "conceptsAddressed",
]);

/** The first path-key argument that is present but unsafe, or undefined. */
export function findUnsafePathArg(args: unknown): { name: string; value: unknown } | undefined {
  if (!args || typeof args !== "object") return undefined;
  for (const [name, value] of Object.entries(args as Record<string, unknown>)) {
    if (!PATH_KEY_ARGS.has(name) || value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (!isSafeKey(v)) return { name, value: v };
    }
  }
  return undefined;
}

/**
 * Wraps server.tool so every tool's handler refuses an unsafe path-key argument
 * before it runs. Call once, before any tool is registered. New tools are covered
 * without anyone remembering to add a check.
 */
export function guardToolPathArgs(server: { tool: (...args: any[]) => any }): void {
  const original = server.tool.bind(server);
  server.tool = (...args: any[]) => {
    const i = args.length - 1;
    const handler = args[i];
    if (typeof handler === "function") {
      args[i] = (input: unknown, ...rest: unknown[]) => {
        const bad = findUnsafePathArg(input);
        if (bad) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Refused: ${bad.name} ${JSON.stringify(bad.value)} is not a valid id (ids cannot be empty or contain / . # $ [ ]). Nothing was changed.`,
              },
            ],
          };
        }
        return handler(input, ...rest);
      };
    }
    return original(...args);
  };
}
