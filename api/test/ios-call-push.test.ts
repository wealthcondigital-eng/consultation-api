/// The iPhone half of call pushes. Android rings from a data message the app
/// handles; iOS has to be rung by an alert the system draws, so what that
/// alert says and how loudly it says it lives in these two builders.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  iosCallAps,
  iosCallEndedAps,
  type CallPush,
} from '@/push/push.service';

const call: CallPush = {
  consultationId: 'c1',
  channelId: 'ch1',
  mode: 'video',
  callerName: 'Asha Rao',
  concern: '  Fever for two days ',
  ringSeconds: 45,
};

describe('iosCallAps', () => {
  it('rings audibly and through a Focus mode', () => {
    const aps = iosCallAps(call);
    assert.equal(aps.sound, 'default');
    assert.equal(aps['interruption-level'], 'time-sensitive');
    assert.equal(aps['content-available'], undefined);
  });

  it('names the caller and puts the concern in the body', () => {
    assert.deepEqual(iosCallAps(call).alert, {
      title: 'Asha Rao',
      body: 'Video consultation · Fever for two days',
    });
  });

  it('says how to answer when there is no concern', () => {
    const aps = iosCallAps({ ...call, mode: 'audio', concern: '  ' });
    assert.deepEqual(aps.alert, {
      title: 'Asha Rao',
      body: 'Audio consultation · tap to answer',
    });
  });
});

describe('iosCallEndedAps', () => {
  it('replaces the ring silently and still wakes an open app', () => {
    const aps = iosCallEndedAps('timeout');
    assert.equal(aps.sound, undefined);
    assert.equal(aps['interruption-level'], 'passive');
    assert.equal(aps['content-available'], 1);
  });

  it('tells a declined call from a missed one', () => {
    const declined = iosCallEndedAps('declined').alert as { body: string };
    const missed = iosCallEndedAps('cancelled').alert as { body: string };
    assert.match(declined.body, /declined/);
    assert.match(missed.body, /Missed/);
  });
});
