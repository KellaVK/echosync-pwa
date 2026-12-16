let sharedCtx: AudioContext | null = null;

export function getUnlockedAudioContext(): AudioContext {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  if (!sharedCtx || sharedCtx.state === 'closed') {
    sharedCtx = new AudioCtx();
  }

  if (sharedCtx.state === 'suspended' || (sharedCtx.state as string) === 'interrupted') {
    void sharedCtx.resume().catch(() => {});
  }

  // Play a 1-sample silent buffer synchronously to guarantee iOS Safari unlocks audio
  try {
    const buf = sharedCtx.createBuffer(1, 1, sharedCtx.sampleRate);
    const src = sharedCtx.createBufferSource();
    src.buffer = buf;
    src.connect(sharedCtx.destination);
    src.start(0);
  } catch {
    // Ignore if already unlocked
  }

  return sharedCtx;
}

/**
 * Ensures the AudioContext actually reaches `running` before media capture or composition starts.
 * Throws explicitly if `resume()` rejects or the context remains suspended/interrupted.
 */
export async function ensureAudioContextRunning(ctx: AudioContext): Promise<void> {
  if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
    await ctx.resume();
  }
  if ((ctx.state as string) !== 'running') {
    throw new Error(`AudioContext failed to reach running state (state: ${ctx.state})`);
  }
}
