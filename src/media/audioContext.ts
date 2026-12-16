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
