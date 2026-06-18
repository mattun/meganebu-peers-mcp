#!/usr/bin/env bun
/**
 * claude-peers broker daemon
 *
 * A singleton HTTP server on localhost:7899 backed by SQLite.
 * Tracks all registered Claude Code peers and routes messages between them.
 *
 * Auto-launched by the MCP server if not already running.
 * Run directly: bun broker.ts
 */

import { Database } from "bun:sqlite";
import { hostname as getHostname } from "node:os";
import type {
  RegisterRequest,
  RegisterResponse,
  HeartbeatRequest,
  SetSummaryRequest,
  ListPeersRequest,
  SendMessageRequest,
  PollMessagesRequest,
  PollMessagesResponse,
  AckMessagesRequest,
  Peer,
  Message,
} from "./shared/types.ts";
import { selectPeersForScope } from "./shared/select-peers.ts";

const PORT = parseInt(process.env.CLAUDE_PEERS_PORT ?? "7899", 10);
const DB_PATH = process.env.CLAUDE_PEERS_DB ?? `${process.env.HOME}/.claude-peers.db`;
const LOCAL_HOSTNAME = getHostname();

// --- Bind host: loopback-only unless remote is EXPLICITLY enabled ---
// Two independent signals are required to expose the broker beyond loopback:
//   1. CLAUDE_PEERS_HOST set to a non-loopback address (e.g. a Tailscale IP)
//   2. CLAUDE_PEERS_ALLOW_REMOTE=1
// A stray/inherited CLAUDE_PEERS_HOST alone can no longer re-open the broker to
// the LAN — it is forced back to 127.0.0.1 with a loud warning. When enabling
// remote intentionally, bind to a specific Tailscale IP and restrict access via
// Tailscale ACL / firewall — never 0.0.0.0 in practice.
const isLoopbackHost = (h: string) =>
  h === "127.0.0.1" || h === "localhost" || h === "::1";
const REQUESTED_HOST = process.env.CLAUDE_PEERS_HOST ?? "127.0.0.1";
const ALLOW_REMOTE = ["1", "true", "yes"].includes(
  (process.env.CLAUDE_PEERS_ALLOW_REMOTE ?? "").toLowerCase()
);
let HOST = REQUESTED_HOST;
if (!isLoopbackHost(REQUESTED_HOST) && !ALLOW_REMOTE) {
  console.error(
    `[broker] SECURITY: CLAUDE_PEERS_HOST=${REQUESTED_HOST} would expose the broker beyond loopback, ` +
      `but CLAUDE_PEERS_ALLOW_REMOTE is not set. Forcing HOST=127.0.0.1. ` +
      `Set CLAUDE_PEERS_ALLOW_REMOTE=1 to intentionally enable remote binding ` +
      `(bind a specific Tailscale IP + restrict via ACL/firewall; never 0.0.0.0).`
  );
  HOST = "127.0.0.1";
} else if (!isLoopbackHost(REQUESTED_HOST) && ALLOW_REMOTE && REQUESTED_HOST === "0.0.0.0") {
  console.error(
    `[broker] WARNING: binding 0.0.0.0 exposes the broker on ALL interfaces. ` +
      `Prefer a specific Tailscale IP. There is no per-message auth on the broker.`
  );
}
const IS_REMOTE = !isLoopbackHost(HOST);

// --- Startup guard: detect port conflict ---
async function checkPortConflict(): Promise<void> {
  try {
    const res = await fetch(`http://${HOST}:${PORT}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = await res.json() as { status: string; peers: number };
      console.error(`[broker] FATAL: Port ${PORT} already in use by another broker (${data.peers} peers registered).`);
      console.error(`[broker] Find it with: lsof -i :${PORT} | grep LISTEN`);
      console.error(`[broker] Kill it first, then restart this broker.`);
      process.exit(1);
    }
  } catch {
    // Port is free (connection refused) — good
  }
}
await checkPortConflict();

// --- Database setup ---

const db = new Database(DB_PATH);
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 3000");

db.run(`
  CREATE TABLE IF NOT EXISTS peers (
    id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    cwd TEXT NOT NULL,
    git_root TEXT,
    tty TEXT,
    summary TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL DEFAULT 'localhost',
    registered_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
  )
`);

// Migration: add hostname column if upgrading from older schema
try {
  db.run("ALTER TABLE peers ADD COLUMN hostname TEXT NOT NULL DEFAULT 'localhost'");
} catch {
  // Column already exists, ignore
}

// Migration: add workspace_id column for workspace-scoped communication
try {
  db.run("ALTER TABLE peers ADD COLUMN workspace_id TEXT");
} catch {
  // Column already exists, ignore
}

// Migration: add surface_id column for cmux-targeted notifications
try {
  db.run("ALTER TABLE peers ADD COLUMN surface_id TEXT");
} catch {
  // Column already exists, ignore
}

db.run(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    text TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (from_id) REFERENCES peers(id),
    FOREIGN KEY (to_id) REFERENCES peers(id)
  )
`);

// Clean up stale peers
// Local peers: PID-based check (immediate, accurate)
// Remote peers: heartbeat-based expiry (60s timeout)
const STALE_HEARTBEAT_MS = 60_000;

function cleanStalePeers() {
  const peers = db.query("SELECT id, pid, hostname, last_seen FROM peers").all() as {
    id: string; pid: number; hostname: string; last_seen: string;
  }[];
  for (const peer of peers) {
    let isStale = false;
    const isLocal = peer.hostname === "localhost" || peer.hostname === LOCAL_HOSTNAME;

    if (isLocal) {
      // Local peer: check PID
      try {
        process.kill(peer.pid, 0);
      } catch {
        isStale = true;
        console.error(`[broker] PURGE local peer ${peer.id} (pid=${peer.pid}, hostname=${peer.hostname}): PID not found. localHostname=${LOCAL_HOSTNAME}`);
      }
    } else {
      // Remote peer: check heartbeat age
      const lastSeen = new Date(peer.last_seen).getTime();
      const age = Date.now() - lastSeen;
      isStale = age > STALE_HEARTBEAT_MS;
      if (isStale) {
        console.error(`[broker] PURGE remote peer ${peer.id} (hostname=${peer.hostname}, pid=${peer.pid}): age=${age}ms > ${STALE_HEARTBEAT_MS}ms, last_seen=${peer.last_seen}`);
      }
    }

    if (isStale) {
      db.run("DELETE FROM peers WHERE id = ?", [peer.id]);
      db.run("DELETE FROM messages WHERE to_id = ? AND delivered = 0", [peer.id]);
    }
  }
}

cleanStalePeers();

// Periodically clean stale peers (every 30s)
setInterval(cleanStalePeers, 30_000);

// --- Prepared statements ---

const insertPeer = db.prepare(`
  INSERT INTO peers (id, pid, cwd, git_root, tty, summary, hostname, workspace_id, surface_id, registered_at, last_seen)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const updateLastSeen = db.prepare(`
  UPDATE peers SET last_seen = ? WHERE id = ?
`);

const updateSummary = db.prepare(`
  UPDATE peers SET summary = ? WHERE id = ?
`);

const deletePeer = db.prepare(`
  DELETE FROM peers WHERE id = ?
`);

const selectAllPeers = db.prepare(`
  SELECT * FROM peers
`);

const insertMessage = db.prepare(`
  INSERT INTO messages (from_id, to_id, text, sent_at, delivered)
  VALUES (?, ?, ?, ?, 0)
`);

const selectUndelivered = db.prepare(`
  SELECT * FROM messages WHERE to_id = ? AND delivered = 0 ORDER BY sent_at ASC
`);

const markDelivered = db.prepare(`
  UPDATE messages SET delivered = 1 WHERE id = ?
`);

// --- Generate peer ID ---

function generateId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

// --- Request handlers ---

function handleRegister(body: RegisterRequest): RegisterResponse {
  const id = generateId();
  const now = new Date().toISOString();
  const hostname = body.hostname ?? "localhost";

  // Remove any existing registration for this PID+hostname (re-registration)
  const existing = db.query("SELECT id FROM peers WHERE pid = ? AND hostname = ?").get(body.pid, hostname) as { id: string } | null;
  if (existing) {
    deletePeer.run(existing.id);
  }

  const workspaceId = body.workspace_id ?? null;
  const surfaceId = body.surface_id ?? null;
  insertPeer.run(
    id,
    body.pid,
    body.cwd,
    body.git_root,
    body.tty,
    body.summary,
    hostname,
    workspaceId,
    surfaceId,
    now,
    now
  );
  return { id };
}

function handleHeartbeat(body: HeartbeatRequest): void {
  updateLastSeen.run(new Date().toISOString(), body.id);
}

function handleSetSummary(body: SetSummaryRequest): void {
  updateSummary.run(body.summary, body.id);
}

function handleListPeers(body: ListPeersRequest): Peer[] {
  let peers = selectPeersForScope(
    selectAllPeers.all() as Peer[],
    body,
    LOCAL_HOSTNAME
  );

  // Exclude the requesting peer
  if (body.exclude_id) {
    peers = peers.filter((p) => p.id !== body.exclude_id);
  }

  // Verify liveness: PID check for local, heartbeat check for remote
  return peers.filter((p) => {
    const isLocal = p.hostname === "localhost" || p.hostname === LOCAL_HOSTNAME;
    if (isLocal) {
      try {
        process.kill(p.pid, 0);
        return true;
      } catch {
        console.error(`[broker] LIST-PEERS purge local peer ${p.id} (pid=${p.pid}, hostname=${p.hostname}): PID not found. localHostname=${LOCAL_HOSTNAME}`);
        deletePeer.run(p.id);
        return false;
      }
    } else {
      // Remote peer: trust heartbeat (stale cleanup handles expiry)
      const lastSeen = new Date(p.last_seen).getTime();
      return Date.now() - lastSeen <= STALE_HEARTBEAT_MS;
    }
  });
}

function handleSendMessage(body: SendMessageRequest): { ok: boolean; error?: string } {
  // Verify target exists
  const target = db.query("SELECT id FROM peers WHERE id = ?").get(body.to_id) as { id: string } | null;
  if (!target) {
    return { ok: false, error: `Peer ${body.to_id} not found` };
  }

  insertMessage.run(body.from_id, body.to_id, body.text, new Date().toISOString());
  return { ok: true };
}

function handlePollMessages(body: PollMessagesRequest): PollMessagesResponse {
  const messages = selectUndelivered.all(body.id) as Message[];
  // Don't mark delivered here — wait for explicit ack from the MCP server
  return { messages };
}

function handleAckMessages(body: AckMessagesRequest): { ok: boolean } {
  for (const id of body.message_ids) {
    markDelivered.run(id);
  }
  return { ok: true };
}

function handleUnregister(body: { id: string }): void {
  deletePeer.run(body.id);
}

// --- /list-messages — read-only history query for dashboards ---

interface ListMessagesRequest {
  git_root?: string | null;        // filter: either from_peer or to_peer has this git_root
  peer_ids?: string[] | null;      // filter: either from_id or to_id in this set
  since?: string | null;           // ISO datetime, inclusive
  limit?: number | null;           // default 100, max 500
}

interface ListMessagesRow {
  id: number;
  from_id: string;
  to_id: string;
  text: string;
  sent_at: string;
  delivered: number;
  from_hostname: string | null;
  from_git_root: string | null;
  from_summary: string | null;
  to_hostname: string | null;
  to_git_root: string | null;
  to_summary: string | null;
}

function handleListMessages(body: ListMessagesRequest): { messages: ListMessagesRow[] } {
  const limit = Math.min(Math.max(body.limit ?? 100, 1), 500);
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (body.git_root) {
    clauses.push("(pf.git_root = ? OR pt.git_root = ?)");
    params.push(body.git_root, body.git_root);
  }
  if (body.peer_ids && body.peer_ids.length > 0) {
    const placeholders = body.peer_ids.map(() => "?").join(",");
    clauses.push(`(m.from_id IN (${placeholders}) OR m.to_id IN (${placeholders}))`);
    params.push(...body.peer_ids, ...body.peer_ids);
  }
  if (body.since) {
    clauses.push("m.sent_at >= ?");
    params.push(body.since);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT m.id, m.from_id, m.to_id, m.text, m.sent_at, m.delivered,
           pf.hostname AS from_hostname, pf.git_root AS from_git_root, pf.summary AS from_summary,
           pt.hostname AS to_hostname, pt.git_root AS to_git_root, pt.summary AS to_summary
    FROM messages m
    LEFT JOIN peers pf ON m.from_id = pf.id
    LEFT JOIN peers pt ON m.to_id = pt.id
    ${where}
    ORDER BY m.sent_at DESC
    LIMIT ?
  `;
  params.push(limit);

  const rows = db.query(sql).all(...params) as ListMessagesRow[];
  return { messages: rows };
}

// --- HTTP Server ---

Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method !== "POST") {
      if (path === "/health") {
        return Response.json({ status: "ok", peers: (selectAllPeers.all() as Peer[]).length });
      }
      return new Response("claude-peers broker", { status: 200 });
    }

    try {
      const body = await req.json();

      switch (path) {
        case "/register":
          return Response.json(handleRegister(body as RegisterRequest));
        case "/heartbeat":
          handleHeartbeat(body as HeartbeatRequest);
          return Response.json({ ok: true });
        case "/set-summary":
          handleSetSummary(body as SetSummaryRequest);
          return Response.json({ ok: true });
        case "/list-peers":
          return Response.json(handleListPeers(body as ListPeersRequest));
        case "/send-message":
          return Response.json(handleSendMessage(body as SendMessageRequest));
        case "/poll-messages":
          return Response.json(handlePollMessages(body as PollMessagesRequest));
        case "/ack-messages":
          return Response.json(handleAckMessages(body as AckMessagesRequest));
        case "/unregister":
          handleUnregister(body as { id: string });
          return Response.json({ ok: true });
        case "/list-messages":
          return Response.json(handleListMessages(body as ListMessagesRequest));
        default:
          return Response.json({ error: "not found" }, { status: 404 });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return Response.json({ error: msg }, { status: 500 });
    }
  },
});

console.error(`[claude-peers broker] listening on ${HOST}:${PORT} (db: ${DB_PATH})${IS_REMOTE ? " [REMOTE MODE]" : ""}`);
