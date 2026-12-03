import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { A2aClient } from "../../src/a2a/client.ts";
import type { ToolCall } from "../../src/approval/call.ts";

let server: Server<undefined> | undefined;
let base = "";
let cardRequests = 0;
let rpcRequests: { method: string; params: Record<string, unknown> }[] = [];
let mode: "message" | "task" | "hang" | "unauthorized" = "message";
let getCalls = 0;

beforeEach(() => {
  cardRequests = 0;
  rpcRequests = [];
  getCalls = 0;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/agent-card.json") {
        cardRequests++;
        return Response.json({
          protocolVersion: "0.3.0",
          name: "fake-a2a",
          description: "test agent",
          url: `${url.origin}/rpc`,
          capabilities: { streaming: false },
        });
      }
      if (url.pathname !== "/rpc") return new Response("not found", { status: 404 });
      const body = await req.json() as { id: number; method: string; params: Record<string, unknown> };
      rpcRequests.push({ method: body.method, params: body.params });
      if (mode === "unauthorized") {
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "Unauthorized" } }, { status: 401 });
      }
      if (body.method === "message/send") {
        if (mode === "message") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              kind: "message",
              messageId: "m-1",
              role: "agent",
              contextId: "ctx-1",
              parts: [{ kind: "text", text: "hello back" }],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { kind: "task", id: "t1", contextId: "ctx-1", status: { state: "working" } },
        });
      }
      if (body.method === "tasks/get") {
        getCalls++;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: mode === "task" && getCalls >= 1
            ? {
              kind: "task",
              id: "t1",
              contextId: "ctx-1",
              status: { state: "completed", message: { kind: "message", role: "agent", parts: [{ kind: "text", text: "task done" }] } },
              artifacts: [{ artifactId: "a1", name: "result", parts: [{ kind: "text", text: "artifact text" }] }],
            }
            : { kind: "task", id: "t1", contextId: "ctx-1", status: { state: "working" } },
        });
      }
      if (body.method === "tasks/cancel") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { kind: "task", id: "t1", contextId: "ctx-1", status: { state: "canceled" } } });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no" } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

function client(o: { check?: (call: ToolCall) => { allow: true } | { allow: false; why: string; endRun: boolean }; timeoutMs?: number } = {}) {
  return new A2aClient({
    name: "fake",
    config: { url: base, token: "tok" },
    check: async (call) => {
      o.check?.(call);
      return o.check ? o.check(call) : { allow: true };
    },
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
    pollMs: 0,
  });
}

describe("A2A client", () => {
  test("fetches and caches the card, then returns a direct message", async () => {
    const c = client();
    expect(await c.send("hello")).toEqual({ text: "hello back", contextId: "ctx-1", failed: false });
    expect(cardRequests).toBe(1);
    expect(rpcRequests[0]!.method).toBe("message/send");
    expect((rpcRequests[0]!.params.message as { contextId?: string }).contextId).toBeUndefined();
    await c.send("again", "ctx-1");
    expect(cardRequests).toBe(1);
    expect((rpcRequests[1]!.params.message as { contextId?: string }).contextId).toBe("ctx-1");
  });

  test("polls a task until it completes and returns status text plus artifacts", async () => {
    mode = "task";
    const r = await client().send("do work");
    expect(getCalls).toBeGreaterThan(0);
    expect(r.state).toBe("completed");
    expect(r.failed).toBe(false);
    expect(r.text).toContain("task done");
    expect(r.text).toContain("artifact text");
    expect(r.contextId).toBe("ctx-1");
  });

  test("times out by cancelling the task", async () => {
    mode = "hang";
    await expect(client({ timeoutMs: 0 }).send("never")).rejects.toThrow(/did not finish in time/);
    expect(rpcRequests.some((r) => r.method === "tasks/cancel")).toBe(true);
  });

  test("approval runs as an a2a_send tool call and can deny it", async () => {
    const calls: ToolCall[] = [];
    const c = client({ check: (call) => { calls.push(call); return { allow: false, why: "no network", endRun: false }; } });
    await expect(c.send("hello")).rejects.toThrow("no network");
    expect(calls[0]!.tool).toBe("a2a_send");
    expect(cardRequests).toBe(0);
  });

  test("a remote JSON-RPC error is surfaced", async () => {
    mode = "unauthorized";
    await expect(client().send("hello")).rejects.toThrow(/Unauthorized/);
  });
});
