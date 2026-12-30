// The Model Context Protocol over stdin and stdout: how an AI program finds and uses our tools. What the tools do is in tools.mjs.
// Two kinds of clients: new ones say with every request which version they speak, older ones start with "initialize".
import fs from "node:fs";
import path from "node:path";
import { INSTRUCTIONS, TOOLS } from "./tools.mjs";
import { HbError } from "./store.mjs";

const NEW = ["2026-07-28"],
  OLD = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
  KEY = "io.modelcontextprotocol/";
const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8"));
const ME = { name: "hunt-browser", version };

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    Object.assign(this, { code, data });
  }
}
/** Answers until the client closes our input. */
export function serve({ input = process.stdin, output = process.stdout, tools = TOOLS } = {}) {
  if (output === process.stdout) console.log = console.error; // only messages may go there
  const going = new Map(); // id -> AbortController
  let old = false,
    rest = "";
  const send = (m) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);

  async function call({ name, arguments: args = {} }, signal) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
    try {
      const wrong = problem(tool.inputSchema, args);
      if (wrong) throw new HbError(wrong);
      const out = await tool.run(args, signal);
      return typeof out === "string" ? { content: [{ type: "text", text: out }] } : out;
    } catch (e) {
      if (!(e instanceof HbError)) console.error(e);
      return { content: [{ type: "text", text: e.message }], isError: true }; // so that the AI can read it and try something else
    }
  }
  function answer(method, params, signal) {
    const meta = params._meta?.[`${KEY}protocolVersion`],
      list = {
        tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
      },
      about = { capabilities: { tools: {} }, instructions: INSTRUCTIONS };
    if (method === "initialize") {
      old = true;
      return {
        protocolVersion: OLD.includes(params.protocolVersion) ? params.protocolVersion : OLD[0],
        serverInfo: ME,
        ...about,
      };
    }
    if (meta === undefined) {
      if (method === "ping") return {};
      if (!old) throw new RpcError(-32602, `Missing _meta field ${KEY}protocolVersion`);
      if (method === "tools/list") return list;
      if (method === "tools/call") return call(params, signal);
      throw new RpcError(-32601, `Unknown method: ${method}`);
    }
    if (!NEW.includes(meta)) throw new RpcError(-32022, "Unsupported protocol version", { supported: NEW, requested: meta });
    if (!params._meta[`${KEY}clientCapabilities`]) throw new RpcError(-32602, `Missing _meta field ${KEY}clientCapabilities`);
    const cache = { ttlMs: 3_600_000, cacheScope: "public" };
    if (method === "server/discover") return { supportedVersions: NEW, ...about, ...cache };
    if (method === "tools/list") return { ...list, ...cache };
    if (method === "tools/call") return call(params, signal);
    throw new RpcError(-32601, `Unknown method: ${method}`);
  }
  async function hear(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "Not JSON" } });
    }
    if (m?.jsonrpc !== "2.0") return send({ id: null, error: { code: -32600, message: "Not a JSON-RPC message" } });
    const { id, method, params = {} } = m;
    if (typeof method !== "string") return; // an answer; we never ask anything
    if (id === undefined) return void (method === "notifications/cancelled" && going.get(params.requestId)?.abort());
    const stop = new AbortController();
    going.set(id, stop);
    let out;
    try {
      const result = await answer(method, params, stop.signal);
      out = {
        result: params._meta?.[`${KEY}protocolVersion`]
          ? { resultType: "complete", ...result, _meta: { [`${KEY}serverInfo`]: ME } }
          : result,
      };
    } catch (e) {
      out = { error: { code: e.code ?? -32603, message: e.message, ...(e.data ? { data: e.data } : {}) } };
    }
    going.delete(id);
    if (!stop.signal.aborted) send({ id, ...out });
  }
  return new Promise((over) => {
    const end = () => {
      for (const s of going.values()) s.abort();
      over();
    };
    input.setEncoding("utf8");
    input.on("data", (d) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop();
      for (const l of lines) if (l.trim()) hear(l);
    });
    input.once("end", end).once("error", end);
    if (input === process.stdin) for (const s of ["SIGINT", "SIGTERM"]) process.once(s, end);
  });
}

/** What is wrong with these arguments, or null. Knows as much of JSON Schema as our tools use. */
export function problem({ properties, required = [] }, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "The arguments must be an object";
  for (const k of required) if (args[k] === undefined) return `"${k}" is missing`;
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(properties, k)) return `Unknown argument "${k}". Use: ${Object.keys(properties).join(", ")}`;
    const p = properties[k],
      fits = {
        string: typeof v === "string",
        boolean: typeof v === "boolean",
        integer: Number.isInteger(v),
        array: Array.isArray(v),
      };
    if (!fits[p.type]) return `"${k}" must be of type ${p.type}`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" must be one of: ${p.enum.join(", ")}`;
    if (p.minimum > v || p.maximum < v) return `"${k}" must be from ${p.minimum} to ${p.maximum}`;
    if (p.type !== "array") continue;
    if (v.length < (p.minItems || 0) || v.length > p.maxItems || v.some((x) => typeof x !== p.items.type))
      return `"${k}" must be a list of ${p.maxItems ? `${p.minItems || 0} to ${p.maxItems}` : `at least ${p.minItems || 0}`}, each of type ${p.items.type}`;
    if (p.items.type !== "object") continue;
    for (const [i, x] of v.entries()) {
      const wrong = problem(p.items, x);
      if (wrong) return `${k}, number ${i + 1}: ${wrong}`;
    }
  }
  return null;
}
