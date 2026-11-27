/**
 * Bash syntax parser backed by web-tree-sitter and tree-sitter-bash.
 * Initializes both WASM binaries once at module load so callers stay synchronous.
 */

import { readFileSync } from "node:fs";
import { Language, Parser, type Node, type Tree } from "web-tree-sitter";
import treeSitterWasm from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import bashWasm from "tree-sitter-bash/tree-sitter-bash.wasm" with { type: "file" };

await Parser.init({ wasmBinary: readFileSync(treeSitterWasm) });
const bash = await Language.load(readFileSync(bashWasm));
const parser = new Parser();
parser.setLanguage(bash);

export type { Node as SyntaxNode, Tree as SyntaxTree };

/** Parse a shell command into a tree-sitter syntax tree. Caller must `.delete()` the tree when done. */
export function parseShell(command: string): Tree {
  const tree = parser.parse(command);
  if (!tree) throw new Error("tree-sitter failed to parse shell command");
  return tree;
}
