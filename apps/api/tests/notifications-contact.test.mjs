import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDatabase } from './helpers/database.mjs';
import { createHttp } from './helpers/http.mjs';
import { decryptPayload } from '../src/modules/mail/crypto.mjs';
import {
  emitWorkspaceNotification,
  notificationMail,
  scheduleNotificationDigests,
} from '../src/modules/notifications/service.mjs';
import { deliverPendingMail } from '../src/modules/mail/worker.mjs';

test('single-branch report notices select only members assigned to that branch', async () => {
  const queries = [];
  const models = {
    Workspace: { findById: () => ({ lean: async () => ({ ownerUserId: 'owner' }) }) },
    Membership: {
      find: (query) => {
        queries.push(query);
        return { lean: async () => [] };
      },
    },
    User: { find: () => ({ lean: async () => [] }) },
  };
  for (const type of ['reports', 'weekly']) {
    await emitWorkspaceNotification('workspace', { type, branchId: 'assigned' }, { models });
    assert.deepEqual(queries.pop(), {
      workspaceId: 'workspace',
      revokedAt: null,
      branchIds: 'assigned',
    });
  }
});

test('legacy notification jobs keep account security notices without disclosing old digest contents', async () => {
  const user = { locale: 'en' },
    deps = { config: { appOrigin: 'https://example.test' } };
  const old = { text: 'Previously captured branch information', essential: false };
  assert.equal(await notificationMail(user, old, deps), null);
  const security = await notificationMail(user, { ...old, essential: true }, deps);
  assert.match(security.text, /settings-security/);
  assert.ok(!security.text.includes(old.text));
});
test('report notifications without a branch scope only target the owner', async () => {
  const recipients = [];
  const models = {
    Workspace: { findById: () => ({ lean: async () => ({ ownerUserId: 'owner' }) }) },
    Membership: { find: () => ({ lean: async () => [{ userId: 'manager' }] }) },
    User: {
      find: (query) => {
        recipients.push(query._id.$in);
        return { lean: async () => [] };
      },
    },
  };
  for (const type of ['reports', 'weekly']) {
    for (const branchIds of [undefined, null, []]) {
      await emitWorkspaceNotification('workspace', { type, branchIds }, { models });
      assert.deepEqual(recipients.pop(), ['owner']);
    }
  }
});

async function account(deps, email) {
  const http = createHttp(deps),
    password = 'Synthetic123!';
  await http.mutate(
    'post',
    '/auth/register',
    { name: 'Synthetic owner', email, password, terms: true, locale: 'en' },
    201,
  );
  const user = await deps.models.User.findOne({ email }).lean();
  const job = await deps.models.MailOutbox.findOne({ userId: user._id, kind: 'verify' }).lean();
  await http.mutate('post', '/auth/verify-email', {
    token: decryptPayload(job.payload, deps.config.mailKey).token,
  });
  await http.mutate('post', '/auth/login', { email, password });
  return { http, user };
}
test('digest batches reach recipients beyond the first thousand eligible users', async () => {
  const deps = await createTestDatabase();
  try {
    const now = new Date('2026-10-26T09:30:00Z');
    deps.now = () => now;
    const users = Array.from({ length: 1001 }, (_, i) => ({
      _id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      email: `digest-${i}@example.test`,
      preferences: { zone: i === 0 ? 'Obsolete/Zone' : 'UTC' },
      verifiedAt: now,
      notificationLastDigestAt: i < 1000 ? now : null,
    }));
    await deps.models.User.collection.insertMany(users);
    const recipient = users.at(-1);
    await deps.models.Notification.insertOne({
      _id: randomUUID(),
      userId: recipient._id,
      title: 'Saved update',
      body: 'Ready',
      path: '/notifications',
      kind: 'feedback',
      createdAt: now,
    });
    await scheduleNotificationDigests(deps);
    await scheduleNotificationDigests(deps);
    assert.equal(
      await deps.models.MailOutbox.countDocuments({ userId: recipient._id, kind: 'notification' }),
      1,
    );
  } finally {
    await deps.cleanup();
  }
});
test('notifications isolate recipients and reads, enqueue private mail and schedule one digest', async () => {
  const deps = await createTestDatabase();
  try {
    const { http, user } = await account(deps, 'notifications@example.test');
    await http.mutate('put', '/workspace', {
      businessName: 'Saved business',
      industry: 'Cafe',
      locale: 'en',
    });
    const workspace = (
      await http.mutate('put', '/workspace/setup', { branchType: 'multiple', branchName: 'First' })
    ).body;
    const other = await account(deps, 'other-notifications@example.test');
    const branch = (
      await http.mutate('post', `/workspaces/${workspace.id}/branches`, { name: 'Second' }, 201)
    ).body;
    await deps.models.Membership.insertOne({
      _id: randomUUID(),
      workspaceId: workspace.id,
      userId: other.user._id,
      role: 'viewer',
      branchIds: [branch.id],
      createdAt: deps.now(),
      updatedAt: deps.now(),
      revokedAt: null,
    });
    await emitWorkspaceNotification(
      workspace.id,
      {
        type: 'feedback',
        title: 'New feedback',
        body: 'Saved response ready',
        branchId: workspace.primaryBranchId,
        path: '/feedbacks',
      },
      deps,
    );
    const notes = (await http.get('/account/notifications')).body.notifications;
    assert.equal(notes.length, 1);
    const unread = (await http.get('/account/notifications')).body;
    assert.equal(unread.unreadCount, 1);
    assert.equal(unread.feedbackUnreadCount, 1);
    assert.equal((await other.http.get('/account/notifications')).body.feedbackUnreadCount, 0);
    assert.equal((await other.http.get('/account/notifications')).body.notifications.length, 0);
    await other.http.mutate('post', '/account/notifications/read', { ids: [notes[0].id] });
    assert.equal((await http.get('/account/notifications')).body.notifications[0].readAt, null);
    let now = new Date('2026-10-26T09:30:00Z');
    deps.now = () => now;
    await scheduleNotificationDigests(deps);
    await scheduleNotificationDigests(deps);
    assert.equal(
      await deps.models.MailOutbox.countDocuments({ userId: user._id, kind: 'notification' }),
      1,
    );
    const outbox = await deps.models.MailOutbox.findOne({ kind: 'notification' }).lean();
    assert.ok(!JSON.stringify(outbox).includes('Saved response ready'));
    const sent = [];
    await deliverPendingMail(deps, { adapter: { send: async (message) => sent.push(message) } });
    assert.equal(sent.filter((m) => m.subject === 'NUVIA updates').length, 1);
    assert.equal(sent.find((m) => m.subject === 'NUVIA updates').to, 'notifications@example.test');
    now = new Date('2026-10-26T09:40:00Z');
    await scheduleNotificationDigests(deps);
    assert.equal(await deps.models.MailOutbox.countDocuments({ kind: 'notification' }), 1);
    await http.mutate('post', '/account/notifications/read', { ids: [notes[0].id] });
    assert.equal((await http.get('/account/notifications')).body.unreadCount, 0);
    assert.equal((await http.get('/account/notifications')).body.feedbackUnreadCount, 0);
    await deps.models.Notification.insertMany(
      Array.from({ length: 101 }, (_, index) => ({
        _id: randomUUID(),
        userId: user._id,
        workspaceId: workspace.id,
        branchIds: [workspace.primaryBranchId],
        kind: 'feedback',
        title: 'Saved feedback ' + index,
        body: 'Synthetic notification',
        path: '/feedbacks',
        readAt: null,
        createdAt: deps.now(),
      })),
    );
    const allUnread = (await http.get('/account/notifications')).body;
    assert.equal(allUnread.notifications.length, 100);
    assert.equal(allUnread.unreadCount, 101);
    assert.equal(allUnread.feedbackUnreadCount, 101);
  } finally {
    await deps.cleanup();
  }
});
test('public contact requests persist bounded validated inputs without exposing stored requests', async () => {
  const deps = await createTestDatabase();
  try {
    const http = createHttp(deps);
    const body = { name: 'Contact owner', email: 'contact@example.test', company: 'Example cafe' };
    await http.agent
      .post('/api/v1/public/contact')
      .set('Origin', 'https://other.example')
      .send(body)
      .expect(403);
    await http.agent
      .post('/api/v1/public/contact')
      .set('Origin', deps.config.appOrigin)
      .send({ ...body, role: 'admin' })
      .expect(422);
    const result = await http.agent
      .post('/api/v1/public/contact')
      .set('Origin', deps.config.appOrigin)
      .send(body)
      .expect(202);
    assert.deepEqual(result.body, { status: 'accepted' });
    assert.equal(await deps.models.ContactRequest.countDocuments({ email: body.email }), 1);
    await http.get('/public/contact', 401);
  } finally {
    await deps.cleanup();
  }
});

test('notification mail rechecks branch changes and revocation after enqueue', async () => {
  const deps = await createTestDatabase();
  try {
    const { http } = await account(deps, 'digest-owner@example.test');
    await http.mutate('put', '/workspace', { businessName: 'Digest business', industry: 'Cafe' });
    const workspace = (
      await http.mutate('put', '/workspace/setup', { branchType: 'multiple', branchName: 'First' })
    ).body;
    const otherBranch = (
      await http.mutate('post', `/workspaces/${workspace.id}/branches`, { name: 'Second' }, 201)
    ).body.id;
    const { user } = await account(deps, 'digest-member@example.test');
    const member = await deps.models.Membership.insertOne({
      _id: randomUUID(),
      workspaceId: workspace.id,
      userId: user._id,
      role: 'viewer',
      branchIds: [workspace.primaryBranchId, otherBranch],
      createdAt: deps.now(),
      updatedAt: deps.now(),
    });
    deps.now = () => new Date('2026-10-26T09:15:00Z');
    const notify = (branchId, title, type = 'feedback') =>
      emitWorkspaceNotification(workspace.id, { branchId, title, body: title, type }, deps);
    await notify(workspace.primaryBranchId, 'Assigned event');
    await notify(otherBranch, 'Restricted event');
    await scheduleNotificationDigests(deps);
    await deps.models.Membership.updateOne(
      { _id: member._id },
      { $set: { branchIds: [workspace.primaryBranchId] } },
    );
    const sent = [];
    const adapter = { send: async (message) => sent.push(message) };
    await deliverPendingMail(deps, { adapter });
    const digest = sent.filter(
      (message) => message.subject === 'NUVIA updates' && message.to === user.email,
    );
    assert.equal(digest.length, 1);
    assert.match(digest[0].text, /Assigned event/);
    assert.doesNotMatch(digest[0].text, /Restricted event/);
    await notify(workspace.primaryBranchId, 'Revoked alert', 'low');
    await deps.models.Membership.updateOne(
      { _id: member._id },
      { $set: { revokedAt: deps.now() } },
    );
    await deliverPendingMail(deps, { adapter });
    assert.equal(
      sent.filter((message) => message.to === user.email && message.text.includes('Revoked alert'))
        .length,
      0,
    );
    assert.equal(
      await deps.models.MailOutbox.countDocuments({
        userId: user._id,
        kind: 'notification',
        status: 'expired',
      }),
      1,
    );
  } finally {
    await deps.cleanup();
  }
});
