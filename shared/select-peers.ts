import type { ListPeersRequest, Peer } from "./types.ts";

export function selectPeersForScope(
  peers: Peer[],
  request: ListPeersRequest,
  localHostname: string
): Peer[] {
  switch (request.scope) {
    case "network":
      return peers;
    case "machine": {
      const hostname = request.hostname ?? localHostname;
      return peers.filter((peer) => peer.hostname === hostname);
    }
    case "directory":
      return peers.filter((peer) => peer.cwd === request.cwd);
    case "repo":
      if (request.git_root) {
        return peers.filter((peer) => peer.git_root === request.git_root);
      }
      return peers.filter((peer) => peer.cwd === request.cwd);
    case "workspace":
      if (!request.workspace_id) {
        return [];
      }
      return peers.filter((peer) => peer.workspace_id === request.workspace_id);
    default:
      return peers;
  }
}
