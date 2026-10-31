/// Reading what whisper.cpp writes, the free on-server transcription.
///
///   npm test
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseWhisperJson } from '@/recordings/transcription.service';

describe('parseWhisperJson', () => {
  it('turns whisper-cli -oj output into text, timed segments and a language', () => {
    const transcript = parseWhisperJson(
      JSON.stringify({
        result: { language: 'hi' },
        transcription: [
          { offsets: { from: 0, to: 2400 }, text: ' Namaste doctor. ' },
          { offsets: { from: 2400, to: 5200 }, text: ' [BLANK_AUDIO]' },
          { offsets: { from: 5200, to: 9000 }, text: ' Mujhe teen din se bukhaar hai.' },
          { offsets: { from: 9000, to: 9500 }, text: ' (coughing)' },
        ],
      }),
    );

    assert.equal(transcript.language, 'hindi');
    // Silence and sound markers are not words anybody said.
    assert.deepEqual(transcript.segments, [
      { start: 0, end: 2.4, text: 'Namaste doctor.' },
      { start: 5.2, end: 9, text: 'Mujhe teen din se bukhaar hai.' },
    ]);
    assert.equal(
      transcript.text,
      'Namaste doctor. Mujhe teen din se bukhaar hai.',
    );
  });

  it('an empty call is an empty transcript, not an error', () => {
    const transcript = parseWhisperJson(
      JSON.stringify({ result: { language: 'en' }, transcription: [] }),
    );

    assert.equal(transcript.text, '');
    assert.deepEqual(transcript.segments, []);
    assert.equal(transcript.language, 'english');
  });
});
