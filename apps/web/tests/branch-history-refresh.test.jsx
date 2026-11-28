import { settleRouteImports } from './route-imports.js';
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import App from '../src/app/App.jsx';
import { authApi } from '../src/features/auth/api.js';
import { productApi } from '../src/features/product/api.js';
import { invalidateResources } from '../src/lib/http/resource-cache.js';

const savedBranch = { id: 'branch', name: 'Saved branch', archivedAt: null };

async function renderHistory(hash, getBranch = () => savedBranch) {
  const workspace = {
    id: 'workspace',
    businessName: 'Saved business',
    industry: 'Cafe',
    role: 'owner',
    onboardingStep: 'complete',
    branches: [getBranch()],
  };
  vi.spyOn(authApi, 'session').mockResolvedValue({
    user: { id: 'owner', emailVerified: true },
    workspace,
  });
  const get = vi
    .spyOn(productApi, 'get')
    .mockImplementation(async (path) =>
      path.includes('/branches')
        ? [getBranch()]
        : path === '/workspaces'
          ? { workspaces: [workspace] }
          : { surveys: [], totalResponses: 0, notifications: [] },
    );
  history.replaceState(null, '', '/#/' + hash);
  render(<App />);
  await settleRouteImports();
  return get;
}

it.each(['branch-history', 'branch-history?id=unknown'])(
  'does not request analytics for %s when the branch cannot be resolved',
  async (hash) => {
    const get = await renderHistory(hash);
    await screen.findByRole('heading', { name: 'Branch history unavailable' });
    expect(get.mock.calls.some(([path]) => path.startsWith('/analytics'))).toBe(false);
  },
);

it('updates the read-only history status after the same branch is archived', async () => {
  let branch = savedBranch;
  const get = await renderHistory('branch-history?id=branch', () => branch);
  await screen.findByRole('heading', { name: 'Saved branch', exact: true });
  expect(get).toHaveBeenCalledWith(
    expect.stringMatching(/^\/analytics\?branchId=branch&/),
    expect.any(AbortSignal),
  );
  expect(
    screen.queryByRole('button', { name: 'Restore branch', exact: true }),
  ).not.toBeInTheDocument();
  branch = { ...branch, archivedAt: '2026-10-27T00:00:00Z' };
  await act(async () => invalidateResources());
  expect(await screen.findByRole('button', { name: 'Restore branch', exact: true })).toBeVisible();
});
