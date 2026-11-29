import { describe, expect, it } from 'vitest';
import { extractAudioStream, findAudioPid, splitAdtsFrames, toMono16k } from '../src/content/hls-audio.ts';

const SAMPLE_RATE_INDEX = { 48000: 3, 44100: 4, 16000: 8 } as const;

/** One ADTS frame whose payload bytes are a recognizable ramp, so reassembly order is checkable. */
function adtsFrame(rateIndex: number, channels: number, payload: number[]): Uint8Array {
  const length = 7 + payload.length;
  const frame = new Uint8Array(length);
  frame[0] = 0xff;
  frame[1] = 0xf1; // syncword, MPEG-4, layer 0, no CRC -- a 7-byte header
  frame[2] = (1 << 6) | ((rateIndex & 0x0f) << 2) | ((channels >> 2) & 0x01);
  frame[3] = ((channels & 0x03) << 6) | ((length >> 11) & 0x03);
  frame[4] = (length >> 3) & 0xff;
  frame[5] = ((length & 0x07) << 5) | 0x1f;
  frame[6] = 0xfc;
  frame.set(payload, 7);
  return frame;
}

/** Wraps an elementary stream in one PES packet, split across 188-byte TS packets. */
function tsPackets(pid: number, elementary: Uint8Array, streamId: number): Uint8Array[] {
  const pes = new Uint8Array(9 + elementary.length);
  pes.set([0x00, 0x00, 0x01, streamId, 0x00, 0x00, 0x80, 0x00, 0x00]);
  pes.set(elementary, 9);
  const packets: Uint8Array[] = [];
  for (let sent = 0; sent < pes.length;) {
    const packet = new Uint8Array(TS_PACKET).fill(0xff);
    packet[0] = 0x47;
    packet[1] = (sent === 0 ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    packet[2] = pid & 0xff;
    const take = Math.min(184, pes.length - sent);
    const padding = 184 - take;
    if (padding === 0) {
      packet[3] = 0x10; // payload only
      packet.set(pes.subarray(sent, sent + take), 4);
    } else {
      // Short final packet: the rest is an adaptation field, exactly as a real muxer pads it.
      packet[3] = 0x30;
      packet[4] = padding - 1;
      packet.set(pes.subarray(sent, sent + take), 4 + padding);
    }
    packets.push(packet);
    sent += take;
  }
  return packets;
}

const TS_PACKET = 188;

function segment(...packetGroups: Uint8Array[][]): Uint8Array {
  const all = packetGroups.flat();
  const bytes = new Uint8Array(all.length * TS_PACKET);
  all.forEach((packet, index) => bytes.set(packet, index * TS_PACKET));
  return bytes;
}

describe('HLS segment audio extraction', () => {
  it('picks the audio PID out of a muxed segment and ignores the video one', () => {
    const audio = adtsFrame(SAMPLE_RATE_INDEX[48000], 2, [1, 2, 3, 4]);
    const video = tsPackets(0x100, new Uint8Array(400).fill(0x5a), 0xe0); // stream id 0xE0 = video
    const bytes = segment(video, tsPackets(0x101, audio, 0xc0));

    expect(findAudioPid(bytes)).toBe(0x101);
  });

  it('reassembles an elementary stream that spans several packets, in order', () => {
    // Longer than one packet's 184-byte payload, so the PES really has to be stitched together.
    const payload = Array.from({ length: 500 }, (_, i) => i & 0xff);
    const frame = adtsFrame(SAMPLE_RATE_INDEX[48000], 2, payload);
    const packets = tsPackets(0x101, frame, 0xc0);
    expect(packets.length).toBeGreaterThan(1);

    const stream = extractAudioStream(segment(packets));

    expect(stream.subarray(0, frame.length)).toEqual(frame);
  });

  it('reads the rate and channel count off the frames it splits', () => {
    const frames = [
      adtsFrame(SAMPLE_RATE_INDEX[44100], 2, [1, 2, 3]),
      adtsFrame(SAMPLE_RATE_INDEX[44100], 2, [4, 5, 6, 7, 8]),
    ];
    const joined = new Uint8Array(frames[0]!.length + frames[1]!.length);
    joined.set(frames[0]!);
    joined.set(frames[1]!, frames[0]!.length);

    const adts = splitAdtsFrames(joined);

    expect(adts?.sampleRate).toBe(44_100);
    expect(adts?.channels).toBe(2);
    expect(adts?.frames.map((f) => f.length)).toEqual([frames[0]!.length, frames[1]!.length]);
  });

  it('survives a stream that does not begin on a frame boundary', () => {
    const frame = adtsFrame(SAMPLE_RATE_INDEX[48000], 1, [9, 9, 9]);
    const ragged = new Uint8Array(3 + frame.length);
    ragged.set([0x12, 0x34, 0x56]); // tail of a frame from the previous segment
    ragged.set(frame, 3);

    expect(splitAdtsFrames(ragged)?.frames).toHaveLength(1);
  });

  it('returns nothing for a segment with no audio rather than guessing', () => {
    const videoOnly = segment(tsPackets(0x100, new Uint8Array(300).fill(0x5a), 0xe0));

    expect(findAudioPid(videoOnly)).toBeUndefined();
    expect(extractAudioStream(videoOnly)).toHaveLength(0);
    expect(splitAdtsFrames(new Uint8Array(0))).toBeUndefined();
  });
});

describe('resampling to the recognizer rate', () => {
  it('resamples 48 kHz down to 16 kHz, keeping the signal length in seconds', () => {
    const source = new Float32Array(48_000);
    for (let i = 0; i < source.length; i++) source[i] = Math.sin(i / 48_000 * 2 * Math.PI * 440);

    const pcm = toMono16k([source], 48_000);

    expect(pcm.length).toBe(16_000); // one second in, one second out
    expect(Math.max(...pcm)).toBeGreaterThan(30_000); // a full-scale sine survives the trip
  });

  it('mixes channels down to mono', () => {
    const left = new Float32Array([1, 1, 1, 1]);
    const right = new Float32Array([-1, -1, -1, -1]);

    expect([...toMono16k([left, right], TARGET)].every((s) => s === 0)).toBe(true);
    expect(toMono16k([left], TARGET)[0]).toBe(32_767);
  });

  it('clamps rather than wrapping when samples run past full scale', () => {
    const hot = new Float32Array([2, -2]);

    expect([...toMono16k([hot], TARGET)]).toEqual([32_767, -32_768]);
  });
});

const TARGET = 16_000;
