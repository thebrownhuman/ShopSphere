import type { AddToCartResponse, CartResponse } from '@shopsphere/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CartProvider, useCart } from './cart';

const apiRequest = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({
  status: 'anonymous' as 'loading' | 'authenticated' | 'anonymous',
  user: null as { id: string } | null,
  request: vi.fn(),
}));
vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  apiRequest,
}));
vi.mock('./auth', () => ({ useAuth: () => auth }));
vi.mock('./pincode', () => ({ usePincode: () => ({ pincode: '560001' }) }));
vi.mock('./analytics', () => ({ track: vi.fn() }));

function cartWith(itemCount: number): CartResponse {
  return { groups: [], saved: [], summary: { itemCount } } as unknown as CartResponse;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function renderCart() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <CartProvider>{children}</CartProvider>
    </QueryClientProvider>
  );
  return renderHook(() => useCart(), { wrapper });
}

beforeEach(() => {
  apiRequest.mockReset();
  auth.request.mockReset();
  auth.status = 'anonymous';
  auth.user = null;
});

describe('CartProvider.add', () => {
  it('keeps the added item when a cart fetch started earlier resolves after the add', async () => {
    // The page-load GET /cart is still in flight when the shopper clicks "Add to cart".
    const initialGet = deferred<CartResponse>();
    apiRequest.mockImplementation((path: string, opts?: { method?: string }) => {
      if (opts?.method === 'POST') {
        return Promise.resolve({
          cart: cartWith(1),
          lineId: 'line-1',
          addOns: [],
        } satisfies Partial<AddToCartResponse>);
      }
      return initialGet.promise;
    });

    const { result } = renderCart();
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith('/cart?pincode=560001', undefined));

    await act(async () => {
      await result.current.add({ sku: 'sku-1', qty: 1 });
    });
    expect(result.current.count).toBe(1);

    // The stale snapshot (taken before the add) lands last; it must not wipe the new line.
    await act(async () => {
      initialGet.resolve(cartWith(0));
      await initialGet.promise;
    });
    expect(result.current.count).toBe(1);
  });

  it('waits for the signed-in session instead of adding to the guest cart while auth loads', async () => {
    // Fresh page load of a signed-in shopper: the silent refresh is still in flight.
    auth.status = 'loading';
    auth.request.mockResolvedValue({ cart: cartWith(1), lineId: 'line-1', addOns: [] });

    const { result } = renderCart();
    await act(async () => {
      await result.current.add({ sku: 'sku-1', qty: 1 });
    });

    // `request` awaits the refresh and sends the bearer token; anonymous `apiRequest` would land
    // the item in the device's guest cart instead of the account cart.
    expect(auth.request).toHaveBeenCalledWith(
      '/cart/items?pincode=560001',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it('lands the add in the account cart when auth resolves while the add is in flight', async () => {
    auth.status = 'loading';
    const post = deferred<Partial<AddToCartResponse>>();
    const accountGet = deferred<CartResponse>();
    auth.request.mockImplementation((_path: string, opts?: { method?: string }) =>
      opts?.method === 'POST' ? post.promise : accountGet.promise,
    );

    const { result, rerender } = renderCart();
    let added!: Promise<unknown>;
    act(() => {
      added = result.current.add({ sku: 'sku-1', qty: 1 });
    });

    // Refresh completes: the cart query now keys on the user and fetches their cart, reading it
    // before the add has committed.
    auth.status = 'authenticated';
    auth.user = { id: 'u1' };
    rerender();
    await waitFor(() =>
      expect(auth.request).toHaveBeenCalledWith('/cart?pincode=560001', undefined),
    );
    await act(async () => {
      accountGet.resolve(cartWith(0));
      await accountGet.promise;
    });

    await act(async () => {
      post.resolve({ cart: cartWith(1), lineId: 'line-1', addOns: [] });
      await added;
    });
    expect(result.current.count).toBe(1);
  });
});
