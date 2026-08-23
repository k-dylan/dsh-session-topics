/*
 * dsh-session-topics — host half.
 *
 * The sidebar shows ONE read-only group 「待办」; it lists SESSIONS (each row
 * is a dedicated conversation, e.g. 「看下明天的工作」). The agent creates such
 * sessions with session_todo_create (title = the requested topic name) and
 * adds them to 待办; session_topic_set only tags/untags EXISTING sessions.
 *
 * Store shape (version 3):
 *   {
 *     version: 3,
 *     todos: { [sessionId]: subTopicName | null },  // present = in 待办
 *     topicOrder: [subTopicName, ...]               // legacy grouping registry
 *   }
 * The client renders 待办 members by session title directly; subTopicName /
 * topicOrder are legacy (kept for compatibility, no longer grouped on screen).
 *
 * Rows in the web profile composition:
 *   - id: session-topics
 *     name: dsh-session-topics
 */
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";

const name = "session-topics";
const inject = [
  "webServer",
  "tools",
  "sessions",
  "sessionTitle",
  "sessionPersistence",
];

/** Absolute path of the durable store. */
const TOPICS_PATH = dshHomePath("session-topics.json");
/** Browser route path (same origin as the app shell). */
const ROUTE_PATH = "/topics.v1";
/** Store format version. */
const STORE_VERSION = 3;
/** Removal signal shared by the tool and the browser route. */
const NONE = "none";
/** Upper bound for a title/name length (chars). */
const TITLE_MAX = 60;

/** In-memory mirror of the store; loaded lazily. */
let cache;

/** Live SSE subscribers (one response per open browser). */
const sseClients = new Set();

/** Push the current { todos } to every connected browser. */
function broadcastTodos(store) {
  if (sseClients.size === 0) return;
  const body = `event: topics\ndata: ${JSON.stringify({ todos: store.todos })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(body);
    } catch {
      sseClients.delete(res);
    }
  }
}

/** SSE subscription handler: initial snapshot, then live updates. */
function sseHandler(req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "connection": "keep-alive",
    "x-accel-buffering": "no",
  });
  sseClients.add(res);
  loadStore()
    .then((store) => {
      try {
        res.write(`event: topics\ndata: ${JSON.stringify({ todos: store.todos })}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    })
    .catch(() => {
      sseClients.delete(res);
    });
  req.on("close", () => {
    sseClients.delete(res);
  });
}

/** Normalize a parsed store (any version) to the current shape. */
function normalizeStore(parsed) {
  const isObj = (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  const version =
    parsed !== null && isObj(parsed) && Number.isInteger(parsed.version)
      ? parsed.version
      : 1;
  const todos = {};
  if (version === 3 && isObj(parsed) && isObj(parsed.todos)) {
    for (const [sid, topic] of Object.entries(parsed.todos)) {
      if (sid !== "" && (topic === null || typeof topic === "string")) {
        todos[sid] = topic === null ? null : String(topic);
      }
    }
    return { version: STORE_VERSION, todos };
  }
  if (version === 2 && isObj(parsed) && isObj(parsed.assignments)) {
    for (const [sid, topic] of Object.entries(parsed.assignments)) {
      if (typeof topic === "string" && topic !== "") {
        todos[sid] = String(topic);
      }
    }
    return { version: STORE_VERSION, todos };
  }
  // v1: `topics: { [sid]: 'todo' }`.
  if (isObj(parsed) && isObj(parsed.topics)) {
    for (const [sid, topic] of Object.entries(parsed.topics)) {
      if (typeof topic === "string" && topic !== "") todos[sid] = null;
    }
  }
  return { version: STORE_VERSION, todos };
}

/** Load (or initialize) the topic store. */
async function loadStore() {
  if (cache !== undefined) return cache;
  try {
    const raw = await readFile(TOPICS_PATH, "utf8");
    cache = normalizeStore(JSON.parse(raw));
  } catch {
    cache = { version: STORE_VERSION, todos: {} };
  }
  return cache;
}

/** Persist the store (temporary file + atomic rename), then push live. */
async function saveStore(store) {
  cache = store;
  await mkdir(dirname(TOPICS_PATH), { recursive: true });
  const tmp = `${TOPICS_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(store, null, 2));
  await rename(tmp, TOPICS_PATH);
  broadcastTodos(store);
}

/** Read one request body as text (bounded). */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Handle one /topics.v1 request. */
async function handleRequest(req, res) {
  const send = (code, body) => {
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method === "GET" || req.method === "HEAD") {
      const store = await loadStore();
      send(200, { todos: store.todos });
      return;
    }
    if (req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (typeof body.sessionId !== "string" || body.sessionId.trim() === "") {
        send(400, { ok: false, error: "invalid sessionId" });
        return;
      }
      const store = await loadStore();
      const incoming = String(body.topic ?? "");
      if (incoming === NONE) delete store.todos[body.sessionId];
      else store.todos[body.sessionId] = null;
      await saveStore(store);
      send(200, { ok: true, todos: store.todos });
      return;
    }
    send(405, { ok: false, error: "method not allowed" });
  } catch (error) {
    send(400, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Model-facing tool: create a brand-new 待办 session with the given title. */
function defineTodoCreateTool() {
  return defineTool({
    name: "session_todo_create",
    description:
      "Create a NEW session — a fresh dedicated conversation — with the requested title and add it to the read-only 「待办」 group in the sidebar. Use it when the user says 新建一个话题/会话叫X、创建一个待办叫X、再新建一个话题叫X并设置成待办, or similar (the title is the session name, e.g. 「看下明天的工作」). The new session appears as its own row inside 待办, fully clickable. Do NOT use session_topic_set for this: that only tags a session that already exists.",
    parameters: {
      title: {
        type: "string",
        required: true,
        description:
          "The new session's title (1-60 chars), e.g. 看下明天的工作.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: {
            type: "boolean",
            required: true,
          },
          sessionId: {
            type: "string",
            required: true,
          },
          title: {
            type: "string",
            required: true,
          },
        },
      },
      render: (args, value) => [
        {
          type: "text",
          text: `已创建新会话「${value.title}」并加入待办（会话 ${value.sessionId}）`,
        },
      ],
    },
    execute: async (args, exec) => {
      const title =
        typeof args.title === "string" ? args.title.trim() : "";
      if (title === "" || title.length > TITLE_MAX) {
        throw new Error(
          `session_todo_create: title must be 1-${TITLE_MAX} characters`
        );
      }
      const callerCwd = exec.agent?.session?.header?.cwd;
      const session = ctx.sessions.create(undefined, {
        meta: {
          ...(typeof callerCwd === "string" && callerCwd !== ""
            ? { cwd: callerCwd }
            : {}),
        },
      });
      ctx.sessionTitle.rename(session, title);
      await ctx.sessionPersistence.create(session.header);
      const store = await loadStore();
      store.todos[session.id] = null;
      await saveStore(store);
      return { ok: true, sessionId: session.id, title };
    },
    presentCall: (args) => ({
      card: "generic",
      heading: "新建待办会话",
      body: args.title,
    }),
  });
}

/** Model-facing tool: tag/untag an EXISTING session in the 待办 group. */
function defineTopicSetTool() {
  return defineTool({
    name: "session_topic_set",
    description:
      "Add an EXISTING session to the sidebar 「待办」 group or remove it. Use it when the user asks to tag/untag a session that already exists (e.g. 把这个会话加入待办). To create a BRAND-NEW session as a todo item, use session_todo_create instead — this tool never creates sessions. topic 'none' removes the session from 待办; 'todo' (or any other value) adds it to 待办.",
    parameters: {
      sessionId: {
        type: "string",
        description:
          "The session id to tag. Omit it to tag the calling agent's own session (the one the user is talking to).",
      },
      topic: {
        type: "string",
        required: true,
        description:
          "'none' removes the session from 待办; 'todo' (or any other value) adds it to 待办.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: {
            type: "boolean",
            required: true,
          },
          sessionId: {
            type: "string",
            required: true,
          },
          topic: {
            type: "string",
            required: true,
            description: "'todo' when added, 'none' when removed.",
          },
        },
      },
      render: (args, value) => [
        {
          type: "text",
          text:
            value.topic === NONE
              ? `会话 ${value.sessionId} 已移出待办`
              : `会话 ${value.sessionId} 已加入待办`,
        },
      ],
    },
    execute: async (args, exec) => {
      const sessionId =
        typeof args.sessionId === "string" && args.sessionId.trim() !== ""
          ? args.sessionId
          : exec.agent?.session?.id;
      if (typeof sessionId !== "string" || sessionId.trim() === "") {
        throw new Error(
          "session_topic_set: no session to tag (sessionId missing and no owning agent)"
        );
      }
      const store = await loadStore();
      const removing = String(args.topic ?? "") === NONE;
      if (removing) delete store.todos[sessionId];
      else store.todos[sessionId] = null;
      await saveStore(store);
      return { ok: true, sessionId, topic: removing ? NONE : "todo" };
    },
    presentCall: (args) => ({
      card: "generic",
      heading: "标记会话话题",
      body: `会话 ${args.sessionId ?? "当前会话"} => ${args.topic}`,
    }),
  });
}

let ctx;

/**
 * Register the topics route and the two agent tools. All are fiber effects:
 * the row unload removes them.
 * @param c - the row's cordis context (webServer + tools mounted).
 */
function apply(c) {
  ctx = c;
  c.effect(
    () =>
      c.webServer.register({
        kind: "exact",
        path: ROUTE_PATH,
        handler: handleRequest,
      }),
    "session-topics: topics route"
  );
  c.effect(
    () =>
      c.webServer.register({
        kind: "exact",
        path: `${ROUTE_PATH}/events`,
        handler: sseHandler,
      }),
    "session-topics: topics sse route"
  );
  c.effect(
    () => c.tools.register(defineTopicSetTool()),
    "session-topics: topic set tool"
  );
  c.effect(
    () => c.tools.register(defineTodoCreateTool()),
    "session-topics: todo create tool"
  );
}

export { name, inject, apply };
