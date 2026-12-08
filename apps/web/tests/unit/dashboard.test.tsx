import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import Stock from '@/app/(erp)/stock/page';
import { renderWithProviders } from '../utils';

describe('stock page', () => {
  it('renders rows from the API', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ item_id: 'i', warehouse_id: 'w', sku: 'MON-24', name: 'Monitor', warehouse: 'WBLR1', qty: 3, value_cents: '300000', reorder_level: 5 }] }), { status: 200, headers: { 'content-type': 'application/json' } })));
    renderWithProviders(<Stock />);
    expect(await screen.findByText('MON-24')).toBeTruthy();
    expect(screen.getByText('₹3,000.00')).toBeTruthy();
  });
});
