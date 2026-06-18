import { describe, expect, test } from "bun:test";
import { selectPeersForScope } from "./select-peers.ts";
import type { ListPeersRequest, Peer } from "./types.ts";

function makePeer(overrides: Partial<Peer>): Peer {
  return {
    id: overrides.id ?? "peer",
    pid: overrides.pid ?? 100,
    cwd: overrides.cwd ?? "/tmp/project",
    git_root: overrides.git_root ?? "/tmp/project",
    tty: overrides.tty ?? null,
    summary: overrides.summary ?? "",
    hostname: overrides.hostname ?? "host-mini",
    workspace_id: overrides.workspace_id ?? null,
    registered_at: overrides.registered_at ?? "2026-04-07T00:00:00.000Z",
    last_seen: overrides.last_seen ?? "2026-04-07T00:00:00.000Z",
  };
}

function makeRequest(overrides: Partial<ListPeersRequest>): ListPeersRequest {
  return {
    scope: overrides.scope ?? "network",
    cwd: overrides.cwd ?? "/tmp/project",
    git_root: overrides.git_root ?? "/tmp/project",
    hostname: overrides.hostname,
    workspace_id: overrides.workspace_id,
    exclude_id: overrides.exclude_id,
  };
}

describe("selectPeersForScope", () => {
  const peers: Peer[] = [
    makePeer({ id: "mini-1", hostname: "host-mini", cwd: "/mini/app", git_root: "/mini/app", workspace_id: "ws-mini" }),
    makePeer({ id: "mini-2", hostname: "host-mini", cwd: "/mini/other", git_root: "/mini/other", workspace_id: "ws-other" }),
    makePeer({ id: "book-1", hostname: "host-book", cwd: "/book/app", git_root: "/book/app", workspace_id: "ws-book" }),
    makePeer({ id: "book-2", hostname: "host-book", cwd: "/mini/app", git_root: "/mini/app", workspace_id: "ws-mini" }),
  ];

  test("machine scope returns only peers on the requested host", () => {
    const result = selectPeersForScope(
      peers,
      makeRequest({ scope: "machine", hostname: "host-book" }),
      "host-mini"
    );

    expect(result.map((peer) => peer.id)).toEqual(["book-1", "book-2"]);
  });

  test("network scope returns peers across all hosts", () => {
    const result = selectPeersForScope(
      peers,
      makeRequest({ scope: "network" }),
      "host-mini"
    );

    expect(result.map((peer) => peer.id)).toEqual(["mini-1", "mini-2", "book-1", "book-2"]);
  });

  test("workspace scope returns only matching workspace peers", () => {
    const result = selectPeersForScope(
      peers,
      makeRequest({ scope: "workspace", workspace_id: "ws-mini" }),
      "host-mini"
    );

    expect(result.map((peer) => peer.id)).toEqual(["mini-1", "book-2"]);
  });

  test("workspace scope returns empty when workspace_id is missing", () => {
    const result = selectPeersForScope(
      peers,
      makeRequest({ scope: "workspace", workspace_id: null }),
      "host-mini"
    );

    expect(result).toEqual([]);
  });
});
