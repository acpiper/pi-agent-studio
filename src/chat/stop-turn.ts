export type StopResult = "stopped" | "unresponsive";

/** Runs `abort`; resolves "unresponsive" if pi has not answered within `timeoutMs`. Rejects if `abort` rejects. */
export async function stopTurn(abort: () => Promise<void>, timeoutMs: number): Promise<StopResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<StopResult>((resolve) => {
    timer = setTimeout(() => resolve("unresponsive"), timeoutMs);
  });
  try {
    return await Promise.race([abort().then((): StopResult => "stopped"), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
