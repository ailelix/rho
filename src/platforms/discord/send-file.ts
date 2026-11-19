import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Outgoing } from "../../gateway/platform.ts";

export const UPLOAD_LIMIT = 10 * 1024 * 1024;

const params = Type.Object({
  path: Type.String({ description: "Path of the file to send, inside the workspace" }),
  caption: Type.Optional(Type.String({ description: "Optional text to send with the file" })),
});

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export function sendFileTool(workspace: string, out: Outgoing): ToolDefinition<typeof params> {
  return {
    name: "send_file",
    label: "Send file",
    description: "Send a file from the workspace to the user in the current chat. Files over 10 MB cannot be uploaded.",
    parameters: params,
    async execute(_id, args) {
      let real: string;
      try {
        real = realpathSync(resolve(workspace, args.path));
      } catch {
        return result(`File not found: ${args.path}`, true);
      }
      if (!inside(realpathSync(workspace), real)) return result(`Refusing to send a file outside the workspace: ${args.path}`, true);
      const st = statSync(real);
      if (!st.isFile()) return result(`Not a file: ${args.path}`, true);
      if (st.size > UPLOAD_LIMIT) return result(`File is larger than 10 MB, so it was not uploaded. It is on the server at ${real}`);
      await out.attach(real, args.caption);
      return result(`Sent ${args.path}`);
    },
  };
}
