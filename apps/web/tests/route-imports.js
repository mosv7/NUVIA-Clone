import { act } from '@testing-library/react';
import { vi } from 'vitest';

export async function settleRouteImports() {
  // Session resolution may select a route before React starts its dynamic import.
  await act(async () => {});
  await act(async () => vi.dynamicImportSettled());
}
