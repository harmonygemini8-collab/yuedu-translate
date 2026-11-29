/**
 * Turns one downloaded HLS segment into the 16 kHz mono PCM the recognizer wants (doc/29 §4.8).
 *
 * This replaces capturing the audio that is playing. Capture put the capture point at the display
 * point, so the caption could never line up with the picture -- delaying the video just moved both
 * together. Reading the segment ourselves lets us recognize the live edge while the player is still
 * tens of seconds behind it, which is what makes the caption land on the right frame.
 *
 * Nothing here is on a deadline: a segment holds about ten seconds of audio and the player is far
 * enough behind that we have roughly thirty to spend on it. That is why this is plain main-thread
 * code rather than the worklet-and-worker arrangement the capture path needed.
 */

/** Fixed MPEG-TS packet size; every packet starts with the sync byte. */
const TS_PACKET_BYTES = 188;
const TS_SYNC = 0x47;
/** ADTS `sampling_frequency_index` table. */
const ADTS_SAMPLE_RATES = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350];
/**
 * Samples per AAC frame as the ADTS header counts them. With SBR (HE-AAC, which Bloomberg's
 * stream uses) the decoder actually emits 2048 samples at twice the signalled rate -- both double,
 * so the frame duration this gives is still right, but the decoded rate is not the signalled one
 * and resampling has to read it off the decoder rather than off the header.
 */
const AAC_FRAME_SAMPLES = 1_024;
const TARGET_RATE = 16_000;

/** Walks a segment's packets, handing each one's payload (adaptation field already skipped) over. */
function eachPacket(segment: Uint8Array, onPayload: (pid: number, startsUnit: boolean, payload: Uint8Array) => void): void {
  for (let at = 0; at + TS_PACKET_BYTES <= segment.length; at += TS_PACKET_BYTES) {
    if (segment[at] !== TS_SYNC) continue;
    const startsUnit = (segment[at + 1]! & 0x40) !== 0;
    const pid = ((segment[at + 1]! & 0x1f) << 8) | segment[at + 2]!;
    const adaptation = (segment[at + 3]! & 0x30) >> 4;
    if (adaptation === 0 || adaptation === 2) continue; // no payload in this packet
    let from = at + 4;
    if (adaptation === 3) from += 1 + segment[from]!;
    if (from >= at + TS_PACKET_BYTES) continue;
    onPayload(pid, startsUnit, segment.subarray(from, at + TS_PACKET_BYTES));
  }
}

/**
 * The PID carrying audio, found from the PES stream id rather than by parsing PAT and PMT: audio
 * stream ids are 0xC0-0xDF, which is enough to tell the one audio track from the video one.
 */
export function findAudioPid(segment: Uint8Array): number | undefined {
  let audioPid: number | undefined;
  eachPacket(segment, (pid, startsUnit, payload) => {
    if (audioPid !== undefined || !startsUnit || payload.length < 4) return;
    if (payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) return;
    const streamId = payload[3]!;
    if (streamId >= 0xc0 && streamId <= 0xdf) audioPid = pid;
  });
  return audioPid;
}

/** The audio track's elementary stream, with TS and PES framing removed. */
export function extractAudioStream(segment: Uint8Array): Uint8Array {
  const audioPid = findAudioPid(segment);
  if (audioPid === undefined) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  eachPacket(segment, (pid, startsUnit, payload) => {
    if (pid !== audioPid) return;
    let data = payload;
    if (startsUnit) {
      // PES: 3-byte start code, stream id, 2-byte length, 2 flag bytes, then the header length.
      if (data.length < 9) return;
      const esFrom = 9 + data[8]!;
      if (esFrom >= data.length) return;
      data = data.subarray(esFrom);
    }
    parts.push(data);
    total += data.length;
  });
  const stream = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { stream.set(part, at); at += part.length; }
  return stream;
}

export interface AdtsStream {
  frames: Uint8Array[];
  sampleRate: number;
  channels: number;
}

/** Splits the elementary stream into ADTS frames, reading the rate and channel count off the first. */
export function splitAdtsFrames(stream: Uint8Array): AdtsStream | undefined {
  const frames: Uint8Array[] = [];
  let sampleRate = 0;
  let channels = 0;
  let at = 0;
  while (at + 7 <= stream.length) {
    // 12-bit syncword: 0xFF then the high nibble of the next byte.
    if (stream[at] !== 0xff || (stream[at + 1]! & 0xf0) !== 0xf0) { at++; continue; }
    const length = ((stream[at + 3]! & 0x03) << 11) | (stream[at + 4]! << 3) | (stream[at + 5]! >> 5);
    if (length < 7 || at + length > stream.length) break;
    if (sampleRate === 0) {
      sampleRate = ADTS_SAMPLE_RATES[(stream[at + 2]! >> 2) & 0x0f] ?? 0;
      channels = ((stream[at + 2]! & 0x01) << 2) | (stream[at + 3]! >> 6);
    }
    frames.push(stream.subarray(at, at + length));
    at += length;
  }
  return sampleRate > 0 && frames.length > 0 ? { frames, sampleRate, channels } : undefined;
}

/**
 * Mixes to mono and resamples to 16 kHz with linear interpolation. Each segment is resampled on its
 * own; the rounding that leaves is a fraction of a sample per segment, far below anything the
 * recognizer or the caption timing can notice.
 */
export function toMono16k(channels: Float32Array[], sourceRate: number): Int16Array {
  const first = channels[0];
  if (!first || first.length === 0) return new Int16Array(0);
  const length = Math.round(first.length * TARGET_RATE / sourceRate);
  const pcm = new Int16Array(length);
  const step = first.length / length;
  for (let i = 0; i < length; i++) {
    const at = i * step;
    const low = Math.floor(at);
    const high = Math.min(low + 1, first.length - 1);
    const toHigh = at - low;
    let sum = 0;
    for (const channel of channels) sum += channel[low]! * (1 - toHigh) + channel[high]! * toHigh;
    const sample = Math.round(sum / channels.length * 32_767);
    pcm[i] = Math.max(-32_768, Math.min(32_767, sample));
  }
  return pcm;
}

function join(parts: Float32Array[]): Float32Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const samples = new Float32Array(total);
  let at = 0;
  for (const part of parts) { samples.set(part, at); at += part.length; }
  return samples;
}

/**
 * One downloaded `.ts` segment in, the PCM the recognizer takes out.
 *
 * The whole segment is resampled in one go rather than frame by frame. An AAC frame is 1024 samples
 * -- at 24 kHz that is 682.67 at the target rate, and rounding each frame separately added 76
 * samples across one real Bloomberg segment, about 1.75s of drift per hour.
 */
export async function segmentToPcm16k(segment: Uint8Array): Promise<Int16Array> {
  const adts = splitAdtsFrames(extractAudioStream(segment));
  if (!adts) return new Int16Array(0);
  const perChannel: Float32Array[][] = [];
  let decodedRate = adts.sampleRate;
  let failure: Error | undefined;
  const decoder = new AudioDecoder({
    output: (frame) => {
      decodedRate = frame.sampleRate;
      for (let channel = 0; channel < frame.numberOfChannels; channel++) {
        const samples = new Float32Array(frame.numberOfFrames);
        frame.copyTo(samples, { planeIndex: channel, format: 'f32-planar' });
        (perChannel[channel] ??= []).push(samples);
      }
      frame.close();
    },
    error: (error) => { failure = error; },
  });
  // No `description`, which is what tells WebCodecs to expect the ADTS framing these frames carry.
  decoder.configure({ codec: 'mp4a.40.2', sampleRate: adts.sampleRate, numberOfChannels: adts.channels });
  const perFrameUs = AAC_FRAME_SAMPLES / adts.sampleRate * 1e6;
  adts.frames.forEach((data, index) => {
    decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(index * perFrameUs), data }));
  });
  await decoder.flush();
  decoder.close();
  if (failure) throw failure;
  return toMono16k(perChannel.map(join), decodedRate);
}
