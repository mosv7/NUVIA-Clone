import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClusteringSample,
  datasetKey,
  queueDatasetJobs,
} from '../src/modules/analysis/datasets.mjs';
import { runJob } from '../src/modules/analysis/service.mjs';

function rows(version, count, pipelineVersion = 'pipeline-1') {
  return Array.from({ length: count }, (_, index) => ({
    _id: `${version}-${index}`,
    text: 'Synthetic review',
    createdAt: new Date('2026-10-25T00:00:00Z'),
    analysis: {
      embeddings: {
        modelVersion: version,
        pipelineVersion,
        vectors: [{ id: `${version}-${index}`, values: [0.5, 0.5] }],
      },
    },
  }));
}

test('clustering never mixes equal-dimension embeddings from different models or pipelines', () => {
  const responses = [...rows('gemini/embedding/d2', 6), ...rows('local-encoder', 5)];
  const sample = buildClusteringSample(responses);
  assert.equal(sample.evidence.length, 6);
  assert.ok(sample.evidence.every((item) => item.id.startsWith('gemini/')));
  assert.equal(sample.parameters.sampled, true);
  const separatePipelines = buildClusteringSample([
    ...rows('same-model', 5, 'cloud-v1'),
    ...rows('same-model', 6, 'local-v1').map((row) => ({
      ...row,
      _id: `other-${row._id}`,
      analysis: {
        embeddings: {
          ...row.analysis.embeddings,
          vectors: [{ id: `other-${row._id}`, values: [0.5, 0.5] }],
        },
      },
    })),
  ]);
  assert.equal(separatePipelines.evidence.length, 6);
  const undersized = buildClusteringSample([...rows('cloud-small', 4), ...rows('local-small', 4)]);
  assert.equal(undersized.evidence.length, 4, 'Different spaces cannot be pooled to reach five');
});

test('dataset cache identity changes when a provider pipeline changes', () => {
  assert.notEqual(
    datasetKey(rows('same-model', 5, 'cloud-v1'), 'day', 'UTC'),
    datasetKey(rows('same-model', 5, 'local-v1'), 'day', 'UTC'),
  );
});

test('Gemini clusters the full authorized text sample even when vectors are missing or incompatible', async (t) => {
  const responses = [
    ...rows('encoder-a', 3),
    ...rows('encoder-b', 2),
    ...rows('no-vector', 1).map((row) => ({ ...row, analysis: null })),
  ].map((row) => ({ ...row, branchId: 'authorized-branch' }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/capabilities'))
      return Response.json({
        schemaVersion: 1,
        pipelineVersion: 'cloud-v1',
        capabilities: [
          { capability: 'clustering', provider: 'gemini', available: true, status: 'ready' },
        ],
      });
    const input = JSON.parse(options.body);
    calls.push(input);
    return Response.json({
      schemaVersion: 1,
      status: 'succeeded',
      capability: 'clustering',
      modelVersion: 'gemini/synthetic',
      pipelineVersion: 'cloud-v1',
      result: { clusters: [], noiseIds: input.evidence.map((item) => item.id) },
    });
  });
  let saved;
  const deps = {
    config: { aiServiceKey: 'synthetic-key', aiServiceUrl: 'http://127.0.0.1', aiTimeoutMs: 100 },
    now: () => new Date('2026-10-26T00:00:00Z'),
    client: { withSession: (fn) => fn({ withTransaction: (commit) => commit() }) },
    models: {
      Response: { aggregate: async () => responses },
      AnalysisJob: {
        async updateOne(_query, update) {
          saved = { ...saved, ...update.$setOnInsert, ...update.$set };
          return { matchedCount: 1 };
        },
        findOne: () => ({ lean: async () => saved }),
        findOneAndUpdate: () => ({ lean: async () => ({ ...saved, attempts: 1 }) }),
      },
    },
  };
  const [job] = await queueDatasetJobs(
    { workspace: { _id: 'workspace', locale: 'en', reportingTimezone: 'UTC' }, branchIds: null },
    { interval: 'day' },
    deps,
  );
  const original = structuredClone(saved);
  delete saved.input.textClusteringSample;
  saved.input.evidence = original.input.textClusteringSample.evidence.slice(0, 5);
  await runJob(job, deps);
  assert.equal(saved.status, 'waiting_for_model');
  assert.equal(saved.error, 'insufficient_evidence');
  assert.equal(calls.length, 0);
  saved.input.evidence = original.input.textClusteringSample.evidence;
  await runJob(job, deps);
  assert.equal(saved.status, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal('vectors' in calls.pop().parameters, false);
  saved = original;
  await runJob(job, deps);
  assert.equal(saved.status, 'succeeded');
  assert.deepEqual(
    calls[0].evidence.map((item) => item.id),
    ['encoder-a-0', 'encoder-a-1', 'encoder-a-2', 'encoder-b-0', 'encoder-b-1', 'no-vector-0'],
  );
  assert.equal('vectors' in calls[0].parameters, false);
  assert.equal(calls[0].parameters.sampled, false);
  assert.deepEqual(saved.input.evidence, calls[0].evidence);
});
