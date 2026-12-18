/// Ringing a doctor whose app is closed.
///
/// Runs the real `ConsultationsService` against a real MongoDB (an in-memory
/// `mongod`, thrown away afterwards) with the real schemas. Only the edges are
/// faked: Firebase, payments, notifications and signalling — each recording
/// what it was asked to do, which is what these tests assert on.
///
///   npm test
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import mongoose, { Types, type Model } from 'mongoose';

import type { CurrentAppUser } from '@/common/auth/app-jwt.guard';
import {
  ConsultationsService,
  toDoctorJson,
} from '@/consultations/consultations.service';
import {
  Consultation,
  ConsultationSchema,
  type ConsultationDoc,
} from '@/database/schemas/consultation.schema';
import {
  DeviceToken,
  DeviceTokenSchema,
  type DeviceTokenDoc,
} from '@/database/schemas/device-token.schema';
import {
  Doctor,
  DoctorSchema,
  type DoctorDoc,
} from '@/database/schemas/doctor.schema';
import { Patient, PatientSchema } from '@/database/schemas/patient.schema';
import { Payment, PaymentSchema } from '@/database/schemas/payment.schema';
import { PushService, type CallPush } from '@/push/push.service';

// The `mongod` the Express service's tests already downloaded, rather than a
// second 77 MB copy for this package.
const serverModules = path.resolve(__dirname, '../../server/node_modules');
const requireFromServer = createRequire(path.join(serverModules, 'x.js'));
const { MongoMemoryServer } = requireFromServer(
  'mongodb-memory-server',
) as typeof import('mongodb-memory-server');

process.env.MONGOMS_DOWNLOAD_DIR ??= path.join(
  serverModules,
  '.cache',
  'mongodb-memory-server',
);

const MINUTE = 60_000;

/// Records every push instead of sending it.
class FakePush {
  calls: { userId: string; call: CallPush }[] = [];
  ended: { userId: string; consultationId: string; reason: string }[] = [];
  withDevices = new Set<string>();

  async sendCall(userId: Types.ObjectId, call: CallPush) {
    this.calls.push({ userId: String(userId), call });
  }

  async sendCallEnded(
    userId: Types.ObjectId,
    consultationId: string,
    reason: string,
  ) {
    this.ended.push({ userId: String(userId), consultationId, reason });
  }

  async usersWithDevices(userIds: Types.ObjectId[]) {
    return new Set(
      userIds.map(String).filter((id) => this.withDevices.has(id)),
    );
  }
}

let mongod: InstanceType<typeof MongoMemoryServer>;
let consultations: Model<ConsultationDoc>;
let doctors: Model<DoctorDoc>;
let devices: Model<DeviceTokenDoc>;
let push: FakePush;
let service: ConsultationsService;

function user(role: 'patient' | 'doctor'): CurrentAppUser {
  const objectId = new Types.ObjectId();
  return { id: String(objectId), objectId, phone: '+919000000000', role };
}

/// An approved, Online doctor last heard from [lastSeenAgoMs] ago.
async function doctor(
  lastSeenAgoMs: number,
  options: {
    hasDevice?: boolean;
    isOnline?: boolean;
    fees?: { video: number | null; audio: number | null };
  } = {},
) {
  const account = user('doctor');
  const record = await doctors.create({
    userId: account.objectId,
    fullName: 'Asha Rao',
    specialty: 'Cardiology',
    verification: { status: 'approved' },
    fees: options.fees ?? { video: 500, audio: 300 },
    availability: {
      isOnline: options.isOnline ?? true,
      lastSeenAt: new Date(Date.now() - lastSeenAgoMs),
    },
  });

  if (options.hasDevice) push.withDevices.add(account.id);

  return { account, record };
}

async function requestFrom(patient: CurrentAppUser) {
  return service.requestInstant(patient, { mode: 'video' } as never);
}

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  consultations = mongoose.model(Consultation.name, ConsultationSchema);
  doctors = mongoose.model(Doctor.name, DoctorSchema);
  devices = mongoose.model(DeviceToken.name, DeviceTokenSchema);
  const patients = mongoose.model(Patient.name, PatientSchema);
  const payments = mongoose.model(Payment.name, PaymentSchema);

  push = new FakePush();

  service = new ConsultationsService(
    consultations,
    doctors,
    patients as never,
    payments as never,
    { clear() {} } as never,
    push as unknown as PushService,
    { async refundUnfulfilled() {} } as never,
    { async dropPending() {} } as never,
  );
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await consultations.deleteMany({});
  await doctors.deleteMany({});
  await devices.deleteMany({});
  push.calls = [];
  push.ended = [];
  push.withDevices.clear();
});

describe('matching', () => {
  it('rings a doctor whose app is open', async () => {
    const { account } = await doctor(10_000);

    const consultation = await requestFrom(user('patient'));

    assert.equal(consultation.status, 'ringing');
    assert.equal(push.calls.length, 1);
    assert.equal(push.calls[0].userId, account.id);
  });

  it('never rings a doctor who has not set a fee', async () => {
    await doctor(10_000, { fees: { video: null, audio: null } });

    const consultation = await requestFrom(user('patient'));

    assert.equal(consultation.status, 'searching');
    assert.equal(push.calls.length, 0);
  });

  it('rings an Online doctor whose app was killed, by push', async () => {
    // Ten minutes of silence: long past the heartbeat, which used to mean
    // "not online" and left this doctor unreachable.
    const { account } = await doctor(10 * MINUTE, { hasDevice: true });

    const consultation = await requestFrom(user('patient'));

    assert.equal(consultation.status, 'ringing');
    assert.equal(push.calls[0].userId, account.id);
  });

  it('gives the push the whole ring to wake the phone', async () => {
    await doctor(10 * MINUTE, { hasDevice: true });

    await requestFrom(user('patient'));

    assert.equal(push.calls[0].call.ringSeconds, 45);
  });

  it('does not ring a closed-app doctor with no device to push to', async () => {
    await doctor(10 * MINUTE, { hasDevice: false });

    const consultation = await requestFrom(user('patient'));

    assert.equal(consultation.status, 'searching');
    assert.equal(push.calls.length, 0);
  });

  it('still rings an Online doctor whose app has been closed for days', async () => {
    // Online means Online until the doctor switches it off — no expiry.
    const { account } = await doctor(3 * 24 * 60 * MINUTE, { hasDevice: true });

    const consultation = await requestFrom(user('patient'));

    assert.equal(consultation.status, 'ringing');
    assert.equal(push.calls[0].userId, account.id);
  });

  it('does not ring a doctor who is Offline', async () => {
    await doctor(10_000, { hasDevice: true, isOnline: false });

    const consultation = await requestFrom(user('patient'));

    assert.equal(consultation.status, 'searching');
  });

  it('prefers a doctor with the app open over one reachable only by push', async () => {
    const closed = await doctor(10 * MINUTE, { hasDevice: true });
    const open = await doctor(10_000, { hasDevice: true });

    // The open-app doctor is the busier one today. They still go first: they
    // answer from the banner in seconds, the other has to wake a phone.
    await consultations.create({
      patientUserId: new Types.ObjectId(),
      patientName: 'Earlier patient',
      mode: 'video',
      status: 'completed',
      channelId: 'consult-earlier',
      doctorId: open.record._id,
      doctorUserId: open.account.objectId,
      requestedAt: new Date(),
    });

    await requestFrom(user('patient'));

    assert.equal(push.calls[0].userId, open.account.id);
    assert.notEqual(push.calls[0].userId, closed.account.id);
  });
});

describe('stopping the ring', () => {
  it('tells the doctor’s phone when the patient cancels', async () => {
    const { account } = await doctor(10 * MINUTE, { hasDevice: true });
    const patient = user('patient');

    const consultation = await requestFrom(patient);
    await service.cancel(patient, consultation.id);

    assert.deepEqual(push.ended, [
      {
        userId: account.id,
        consultationId: consultation.id,
        reason: 'cancelled',
      },
    ]);
  });

  it('does not push a call-ended when nothing was ringing', async () => {
    const patient = user('patient');

    const consultation = await requestFrom(patient);
    await service.cancel(patient, consultation.id);

    assert.equal(consultation.status, 'searching');
    assert.equal(push.ended.length, 0);
  });

  it('stops the decliner’s other devices and rings the next doctor', async () => {
    const first = await doctor(10_000, { hasDevice: true });
    const patient = user('patient');

    const consultation = await requestFrom(patient);
    const rungFirst = push.calls[0].userId;
    const declining = rungFirst === first.account.id ? first : null;
    assert.ok(declining, 'the only doctor is rung first');

    const second = await doctor(10_000, { hasDevice: true });
    await service.decline(declining.account, consultation.id);

    assert.deepEqual(push.ended, [
      {
        userId: first.account.id,
        consultationId: consultation.id,
        reason: 'declined',
      },
    ]);
    assert.equal(push.calls.at(-1)?.userId, second.account.id);
  });

  it('stops a ring that timed out and moves on', async () => {
    const first = await doctor(10 * MINUTE, { hasDevice: true });
    const patient = user('patient');

    const consultation = await requestFrom(patient);

    // Forty-six seconds later, as the patient's next poll sees it.
    await consultations.updateOne(
      { _id: consultation.id },
      { ringingAt: new Date(Date.now() - 46_000) },
    );
    const second = await doctor(10 * MINUTE, { hasDevice: true });

    const after = await service.byId(patient, consultation.id);

    assert.deepEqual(push.ended, [
      {
        userId: first.account.id,
        consultationId: consultation.id,
        reason: 'timeout',
      },
    ]);
    assert.equal(after.status, 'ringing');
    assert.equal(push.calls.at(-1)?.userId, second.account.id);
  });

  it('keeps ringing at 40 seconds — inside the longer window', async () => {
    await doctor(10 * MINUTE, { hasDevice: true });
    const patient = user('patient');

    const consultation = await requestFrom(patient);
    await consultations.updateOne(
      { _id: consultation.id },
      { ringingAt: new Date(Date.now() - 40_000) },
    );

    const after = await service.byId(patient, consultation.id);

    assert.equal(after.status, 'ringing');
    assert.equal(push.ended.length, 0);
  });
});

describe('what a patient is shown', () => {
  it('lists a closed-app Online doctor as available now', async () => {
    const { record } = await doctor(10 * MINUTE);

    assert.equal(toDoctorJson(record).isAvailableNow, true);
  });

  it('still lists an Online doctor whose app has been closed for days', async () => {
    const { record } = await doctor(3 * 24 * 60 * MINUTE);

    assert.equal(toDoctorJson(record).isAvailableNow, true);
  });

  it('does not list an Offline doctor, however recently seen', async () => {
    const { record } = await doctor(10_000, { isOnline: false });

    assert.equal(toDoctorJson(record).isAvailableNow, false);
  });

  it('lists exactly the doctors matching would ring', async () => {
    const open = await doctor(10_000);
    const closedWithDevice = await doctor(10 * MINUTE, { hasDevice: true });
    const closedNoDevice = await doctor(10 * MINUTE, { hasDevice: false });
    const offline = await doctor(10_000, { hasDevice: true, isOnline: false });

    const reachable = await ConsultationsService.reachableDoctorIds(
      [open, closedWithDevice, closedNoDevice, offline].map((d) => d.record),
      push,
    );

    assert.deepEqual(
      [...reachable].sort(),
      [String(open.record._id), String(closedWithDevice.record._id)].sort(),
    );
    assert.equal(
      toDoctorJson(closedNoDevice.record, reachable).isAvailableNow,
      false,
    );
  });
});

describe('PushService.usersWithDevices', () => {
  it('answers which users have a registered device', async () => {
    const real = new PushService(devices);
    const withDevice = new Types.ObjectId();
    const without = new Types.ObjectId();

    await real.register(withDevice, 'token-1', 'android');
    await real.register(withDevice, 'token-2', 'android');

    const found = await real.usersWithDevices([withDevice, without]);

    assert.deepEqual([...found], [String(withDevice)]);
  });
});
