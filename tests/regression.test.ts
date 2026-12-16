import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureAudioContextRunning } from '../src/media/audioContext';
import { CameraEngine } from '../src/media/cameraEngine';
import { buildTimeShiftedPcm, hasRecordedAudio, strongestAudioChannel } from '../src/media/compositor';

describe('EchoSync Audio Regression Checks', () => {
  it('does not mistake silent encoded samples or an isolated click for usable audio', () => {
    const pcm = new Float32Array(48000);
    expect(hasRecordedAudio(pcm)).toBe(false);
    pcm[100] = 0.5;
    expect(hasRecordedAudio(pcm)).toBe(false);
    pcm.fill(0.003, 200, 400);
    expect(hasRecordedAudio(pcm)).toBe(true);
  });

  it('keeps speech on the right channel when the left channel is silent', () => {
    const left = new Float32Array(1000);
    const right = new Float32Array(1000).fill(0.02, 100, 200);
    const chosen = strongestAudioChannel({
      numberOfChannels: 2,
      getChannelData: (channel) => channel ? right : left,
    });
    expect(chosen).toBe(right);
    expect(hasRecordedAudio(buildTimeShiftedPcm(chosen, 1000, 150, 0, 1000))).toBe(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ensureAudioContextRunning throws when resume rejects or state stays non-running', async () => {
    const rejectingCtx = {
      state: 'suspended',
      resume: vi.fn().mockRejectedValue(new Error('NotAllowedError: user gesture required')),
    } as unknown as AudioContext;

    await expect(ensureAudioContextRunning(rejectingCtx)).rejects.toThrow(
      'NotAllowedError: user gesture required',
    );

    const stuckCtx = {
      state: 'interrupted',
      resume: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioContext;

    await expect(ensureAudioContextRunning(stuckCtx)).rejects.toThrow(
      'AudioContext failed to reach running state (state: interrupted)',
    );

    const okCtx = {
      state: 'running',
      resume: vi.fn(),
    } as unknown as AudioContext;

    await expect(ensureAudioContextRunning(okCtx)).resolves.toBeUndefined();
    expect(okCtx.resume).not.toHaveBeenCalled();
  });

  it('CameraEngine refuses to silently fall back to synthetic audio when mic is denied in non-demo mode', async () => {
    const mockCtx2d = {
      createLinearGradient: () => ({ addColorStop: () => {} }),
      createRadialGradient: () => ({ addColorStop: () => {} }),
      fillRect: () => {},
      beginPath: () => {},
      arc: () => {},
      fill: () => {},
      roundRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      scale: () => {},
      rotate: () => {},
      drawImage: () => {},
      fillStyle: '',
      filter: '',
    };
    const mockCanvas = {
      width: 720,
      height: 1280,
      getContext: () => mockCtx2d,
      captureStream: () => ({
        getVideoTracks: () => [{ kind: 'video' }],
      }),
    };
    vi.stubGlobal('document', {
      createElement: () => mockCanvas,
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockRejectedValue(new Error('Permission denied')),
      },
    });

    const videoEl = { dataset: {}, style: {}, readyState: 0 } as unknown as HTMLVideoElement;
    const engine = new CameraEngine(videoEl);

    const onConfirmedStart = vi.fn();
    const onError = vi.fn();

    await engine.startSinglePassRecording({
      orientation: 'portrait',
      lens: '1x',
      demoMode: false,
      onConfirmedStart,
      onError,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain('Permission denied');
    expect(onConfirmedStart).not.toHaveBeenCalled();
  });

  it('shifts spoken-phrase burst timing accurately while wrapping trailing ambient floor to t=0', () => {
    const sr = 1000; // 1 kHz synthetic rate for exact ms indexing
    const pcm = new Float32Array(5000); // 5.0 s
    // Ambient floor 0.02 throughout, speech burst at 200..600 ms
    pcm.fill(0.02);
    for (let i = 200; i < 600; i++) {
      pcm[i] = 0.65;
    }

    const shifted = buildTimeShiftedPcm(pcm, sr, 1500, 0, 5000);

    // 0..1499 ms filled with trailing 0.02 ambient noise
    expect(shifted[0]).toBeCloseTo(0.02, 4);
    expect(shifted[1400]).toBeCloseTo(0.02, 4);
    // Speech burst moved from 200..600 ms to 1700..2100 ms
    expect(shifted[1650]).toBeCloseTo(0.02, 4);
    expect(shifted[1700]).toBeCloseTo(0.65, 4);
    expect(shifted[2050]).toBeCloseTo(0.65, 4);
  });
});
