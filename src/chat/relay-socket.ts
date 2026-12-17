import { tmpdir } from "node:os";
import { join } from "node:path";

export function relaySocketPath(relayId: string): string {
  return join(tmpdir(), `pi-studio-${relayId}.sock`);
}
