import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateResponses } from '../src/modules/analytics/service.mjs';

test('legacy unrecognized labels contribute no score and leave valid mentions intact', () => {
  const metrics = aggregateResponses([
    {
      createdAt: new Date('2026-10-26T12:00:00Z'),
      branchId: 'branch',
      analysis: {
        sentiment: { label: 'unknown' },
        aspects: {
          mentions: [
            { aspect: 'service', label: 'positive' },
            { aspect: 'service', label: 'unexpected' },
          ],
        },
      },
    },
  ]);
  assert.deepEqual(metrics.sentimentDistribution, {});
  assert.equal(metrics.aspectScores[0].score, 10);
  assert.equal(metrics.aspectScores[0].mentions, 1);
  assert.equal(metrics.totalResponses, 1);
});

test('analytics derives customer satisfaction only from valid saved five-point rating answers', () => {
  const base = {
    createdAt: new Date('2026-10-26T10:00:00Z'),
    branchId: 'branch',
    branchName: 'Saved branch',
    analysisStatus: 'waiting_for_model',
    questions: [
      { id: 'rating', type: 'rating' },
      { id: 'nps', type: 'nps' },
    ],
  };
  const metrics = aggregateResponses([
    {
      ...base,
      answers: [
        { questionId: 'rating', value: 5 },
        { questionId: 'nps', value: 10 },
      ],
    },
    { ...base, answers: [{ questionId: 'rating', value: 3 }] },
    { ...base, answers: [{ questionId: 'rating', value: 100 }] },
    { ...base, answers: [{ questionId: 'rating', value: '5' }] },
  ]);
  assert.equal(metrics.averageRating, 4);
  assert.equal(metrics.ratingAnswerCount, 2);
  assert.equal(metrics.comparisons[0].averageRating, 4);
  assert.equal(metrics.trends[0].averageRating, 4);
  assert.equal(metrics.analyzedResponses, 0);
});

test('analytics has no fabricated satisfaction when no rating answer exists', () => {
  const metrics = aggregateResponses([]);
  assert.equal(metrics.averageRating, null);
  assert.equal(metrics.ratingAnswerCount, 0);
});
