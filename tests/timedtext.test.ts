import { describe, expect, it } from 'vitest';
import { parseTimedText } from '../src/content/timedtext';

const file = (events: unknown[]) => JSON.stringify({ wireMagic: 'pb3', events });

describe('parseTimedText', () => {
  it('reads a caption file written by people: one line per event, with its own times', () => {
    const cues = parseTimedText(
      file([
        { tStartMs: 18640, dDurationMs: 3240, segs: [{ utf8: 'We are no strangers' }] },
        { tStartMs: 22640, dDurationMs: 4320, segs: [{ utf8: 'You know the rules' }, { utf8: ' and so do I' }] },
        { tStartMs: 30000, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
      ]),
      '',
    );
    expect(cues).toEqual([
      { start: 18640, end: 21880, text: 'We are no strangers' },
      { start: 22640, end: 26960, text: 'You know the rules and so do I' },
    ]);
  });

  it('cuts automatic captions into sentences at the end punctuation and at pauses', () => {
    const word = (t: number, utf8: string) => ({ tStartMs: t, segs: [{ utf8 }] });
    const cues = parseTimedText(
      file([
        { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: 'this' }, { utf8: ' is', tOffsetMs: 300 }, { utf8: ' it.', tOffsetMs: 600 }, { utf8: ' now', tOffsetMs: 900 }, { utf8: ' we', tOffsetMs: 1200 }] },
        { tStartMs: 2300, dDurationMs: 500, segs: [{ utf8: '\n' }] },
        // A pause of three seconds ends the sentence even without punctuation.
        word(6000, 'next'),
        word(6300, 'thing'),
      ]),
      'asr',
    );
    expect(cues.map((c) => c.text)).toEqual(['this is it.', 'now we', 'next thing']);
    expect(cues[0]).toMatchObject({ start: 1000 });
    // Timing is the time the words were spoken, not when the file's event began.
    expect(cues[1]).toMatchObject({ start: 1900 });
  });

  it('keeps a cue from overlapping the next one and cuts very long runs', () => {
    const words = Array.from({ length: 60 }, (_, i) => ({ utf8: ` word${i}`, tOffsetMs: i * 200 }));
    const cues = parseTimedText(file([{ tStartMs: 0, dDurationMs: 12000, segs: words }]), 'asr');
    expect(cues.length).toBeGreaterThan(1);
    for (let i = 0; i < cues.length - 1; i++) expect(cues[i]!.end).toBeLessThanOrEqual(cues[i + 1]!.start);
    for (const cue of cues) expect(cue.text.length).toBeLessThan(130);
  });

  it('puts no spaces between Chinese or Japanese words', () => {
    const cues = parseTimedText(file([{ tStartMs: 0, segs: [{ utf8: '你好' }, { utf8: '世界', tOffsetMs: 300 }, { utf8: '。', tOffsetMs: 600 }] }]), 'asr');
    expect(cues.map((c) => c.text)).toEqual(['你好世界。']);
  });

  it('ignores a body that is not a caption file', () => {
    expect(parseTimedText('', '')).toEqual([]);
    expect(parseTimedText('<xml/>', 'asr')).toEqual([]);
    expect(parseTimedText('{"events": 3}', '')).toEqual([]);
    expect(parseTimedText(file([{ segs: [{ utf8: 'no time' }] }, null]), '')).toEqual([]);
  });

  describe('WebVTT, the format every player outside YouTube ships', () => {
    it('reads cues, by the kind and by the body alone', () => {
      const body = [
        'WEBVTT',
        '',
        '1',
        '00:00:04.000 --> 00:00:08.000',
        'The NVIDIA board has announced',
        'that Jensen Huang is out as CEO.',
        '',
        '2',
        '00:00:08.000 --> 00:00:11.500',
        'That was kickstarted just days earlier.',
      ].join('\n');
      const expected = [
        { start: 4000, end: 8000, text: 'The NVIDIA board has announced that Jensen Huang is out as CEO.' },
        { start: 8000, end: 11500, text: 'That was kickstarted just days earlier.' },
      ];
      expect(parseTimedText(body, 'vtt')).toEqual(expected);
      // The hook cannot always say what it caught, so the body is recognised on its own.
      expect(parseTimedText(body, '')).toEqual(expected);
    });

    it('leaves the times alone when the file carries an HLS X-TIMESTAMP-MAP', () => {
      // The player that drew these ten seconds early (900000 / 90000) subtracted this offset from
      // the video's clock; it belongs to the stream's decoder, so the cue times stand as written.
      const cues = parseTimedText(
        ['WEBVTT', 'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000', '', '00:00:39.000 --> 00:00:42.000', 'all the elements of a movie script.'].join('\n'),
        'vtt',
      );
      expect(cues).toEqual([{ start: 39000, end: 42000, text: 'all the elements of a movie script.' }]);
    });

    it('steps over cue settings, note blocks, styling tags and the byte order mark', () => {
      const cues = parseTimedText(
        [
          '﻿WEBVTT',
          '',
          'NOTE this block has no arrow and is not a cue',
          '',
          '00:00:01.000 --> 00:00:02.000 align:start position:10%',
          '<v Reporter><c.yellow>Hello</c> there',
          '',
          'STYLE',
          '::cue { color: peachpuff }',
        ].join('\r\n'),
        'vtt',
      );
      expect(cues).toEqual([{ start: 1000, end: 2000, text: 'Hello there' }]);
    });

    it('reads the shorter MM:SS.mmm stamp and drops cues that are empty or end before they start', () => {
      const cues = parseTimedText(
        ['WEBVTT', '', '02:03.500 --> 02:05.000', 'short form', '', '00:00:09.000 --> 00:00:09.000', 'zero length', '', '00:00:20.000 --> 00:00:21.000', '  '].join('\n'),
        'vtt',
      );
      expect(cues).toEqual([{ start: 123500, end: 125000, text: 'short form' }]);
    });

    it('splits a paragraph held on screen for half a minute into its sentences, at their own times', () => {
      // Broadcast roll-up captions converted to WebVTT look like this: one cue, one paragraph, held
      // for as long as it takes to say it -- so its last sentence is on screen long before anyone
      // has said it. Each sentence gets the share of the span its length earns.
      const cues = parseTimedText(
        ['WEBVTT', '', '00:00:10.000 --> 00:00:40.000', 'Fascinating story by our colleague. Caught my eye and I know it caught yours too. So I have been asking everybody.'].join('\n'),
        'vtt',
      );
      expect(cues).toHaveLength(3);
      expect(cues.map((cue) => cue.text)).toEqual(['Fascinating story by our colleague.', 'Caught my eye and I know it caught yours too.', 'So I have been asking everybody.']);
      // In order, touching, and still inside the cue the file gave.
      expect(cues[0]!.start).toBe(10000);
      expect(cues.at(-1)!.end).toBeCloseTo(40000, 6);
      for (const [i, cue] of cues.entries()) {
        expect(cue.end).toBeGreaterThan(cue.start);
        if (i > 0) expect(cue.start).toBe(cues[i - 1]!.end);
      }
      // The longest sentence is on screen longest.
      expect(cues[1]!.end - cues[1]!.start).toBeGreaterThan(cues[2]!.end - cues[2]!.start);
    });

    it('leaves ordinary subtitles alone: a cue has to be both long and wordy to be a paragraph', () => {
      // Either test on its own would catch normal subtitles. A line can sit on screen for twenty
      // seconds over a silence, and a wordy one can go by in three; neither is a rolled-up
      // paragraph, and splitting them would move captions the author placed by hand.
      const held = 'A line left on screen for a while. And a second sentence after it.';
      const quick = 'Well. I had not thought of it that way before, and now I am not sure what to say to you.';
      const cues = parseTimedText(
        ['WEBVTT', '', '00:01:00.000 --> 00:01:20.000', held, '', '00:02:00.000 --> 00:02:03.000', quick, ''].join('\n'),
        'vtt',
      );
      expect(cues.map((cue) => cue.text)).toEqual([held, quick]);
    });

    it('does not mistake an abbreviation for the end of a sentence', () => {
      // "U.S." and "Dept." are why a boundary has to leave a sentence's worth of text behind it.
      const text = 'The U.S. Dept. of Labor said the revision was larger than anyone had expected it to be. It changed the picture.';
      const cues = parseTimedText(['WEBVTT', '', '00:00:10.000 --> 00:00:40.000', text].join('\n'), 'vtt');
      expect(cues.map((cue) => cue.text)).toEqual([
        'The U.S. Dept. of Labor said the revision was larger than anyone had expected it to be.',
        'It changed the picture.',
      ]);
    });

    it('leaves a normally authored file alone, however its sentences fall', () => {
      // Short cues are one caption as written. Splitting those would cut a caption in half and show
      // the pieces at times the author never chose.
      const cues = parseTimedText(
        ['WEBVTT', '', '00:00:01.000 --> 00:00:04.000', 'Yes. No. Maybe.', '', '00:00:10.000 --> 00:00:30.000', 'One long unbroken thought with no full stop'].join('\n'),
        'vtt',
      );
      expect(cues).toEqual([
        { start: 1000, end: 4000, text: 'Yes. No. Maybe.' },
        { start: 10000, end: 30000, text: 'One long unbroken thought with no full stop' },
      ]);
    });
  });
});
