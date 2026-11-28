import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { listSurveys } from '../src/modules/surveys/service.mjs';
import { createTestDatabase } from './helpers/database.mjs';

test('survey list batches historical distribution visibility and scoped channel counts', async (t) => {
  const deps = await createTestDatabase();
  try {
    const workspaceId = randomUUID(),
      branchId = randomUUID(),
      otherBranch = randomUUID();
    const now = Date.now();
    const survey = (title, order, fields = {}) => ({
      _id: randomUUID(),
      workspaceId,
      title,
      description: '',
      locale: 'en',
      questions: [],
      status: 'draft',
      revision: 1,
      version: 1,
      createdAt: new Date(now),
      updatedAt: new Date(now - order),
      ...fields,
    });
    const published = survey('published', 0, { status: 'published' });
    const draft = survey('assigned draft', 1, { draftBranchIds: [branchId] });
    const historical = survey('hidden historical distribution', 2, { status: 'closed' });
    const ownerDrafts = Array.from({ length: 201 }, (_, i) => survey('owner draft ' + i, i + 3));
    await deps.models.Survey.insertMany([
      published,
      draft,
      historical,
      ...ownerDrafts,
      survey('removed', 0, { deletedAt: new Date() }),
      survey('archived', 0, { status: 'archived' }),
      survey('foreign', 0, { workspaceId: randomUUID() }),
    ]);
    const link = (surveyId, targetBranch, enabled, age) => ({
      _id: randomUUID(),
      workspaceId,
      surveyId,
      branchId: targetBranch,
      revision: 1,
      token: randomUUID(),
      enabled,
      version: 1,
      createdAt: new Date(now - age),
    });
    const active = link(published._id, branchId, true, 0);
    const retired = link(published._id, branchId, false, 1);
    await deps.models.SurveyLink.insertMany([
      retired,
      active,
      link(historical._id, branchId, true, 0),
      link(historical._id, otherBranch, false, 1),
    ]);
    await deps.models.Response.collection.insertMany(
      [
        [branchId, 'qr'],
        [branchId, 'link'],
        [branchId, 'unknown'],
        [otherBranch, 'qr'],
      ].map(([branch, sourceChannel]) => ({
        _id: randomUUID(),
        workspaceId,
        surveyId: published._id,
        branchId: branch,
        linkId: active._id,
        idempotencyKey: randomUUID(),
        sourceChannel,
      })),
    );
    const linksRead = t.mock.method(deps.models.SurveyLink, 'find');
    const countsRead = t.mock.method(deps.models.Response, 'aggregate');
    const access = { workspace: { _id: workspaceId }, role: 'owner', branchIds: null };
    const owner = await listSurveys(access, deps);
    assert.deepEqual(
      owner.map((s) => s.id),
      [published, draft, historical, ...ownerDrafts].map((s) => s._id),
    );
    assert.equal(linksRead.mock.callCount(), 2);
    assert.equal(countsRead.mock.callCount(), 2);
    assert.equal(owner[0].responseCount, 4);
    assert.deepEqual(owner[0].responsesByChannel, { qr: 2, link: 1 });
    const manager = await listSurveys({ ...access, role: 'manager', branchIds: [branchId] }, deps);
    assert.deepEqual(
      manager.map((s) => s.id),
      [published._id, draft._id],
    );
    assert.equal(manager[0].responseCount, 3);
    assert.deepEqual(manager[0].responsesByChannel, { qr: 1, link: 1 });
    assert.deepEqual(
      manager[0].links,
      [active, retired].map((l) => ({
        id: l._id,
        branchId,
        revision: 1,
        enabled: l.enabled,
        token: l.token,
        url: deps.config.appOrigin + '/#/s/' + l.token,
      })),
    );
    assert.deepEqual(manager[1].responsesByChannel, { qr: 0, link: 0 });
    const viewer = await listSurveys({ ...access, role: 'viewer', branchIds: [branchId] }, deps);
    assert.deepEqual(viewer, [manager[0]]);
  } finally {
    await deps.cleanup();
  }
});
