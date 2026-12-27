import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../lib/db';
import { addToCartSchema, constraintsSchema, evalUserSchema } from '../lib/schemas';
import { createEvalUser, signup } from '../lib/services/auth';
import { addToCart, placeOrder, previewOrder } from '../lib/services/commerce';
import { getProfile, updateProfile } from '../lib/services/profile';

// Fixed 20:00 Asia/Kolkata (14:30 UTC).
const NOW = new Date('2026-01-01T14:30:00Z');
const userIds: string[] = [];

function mustOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  if (!res.ok) throw new Error(`Expected ok result, got: ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: true }>;
}

async function pickOpenDish(): Promise<string> {
  const res = await getPool().query(
    `SELECT d.id
     FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
     WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
     ORDER BY d.id LIMIT 1`,
  );
  if (!res.rows[0]) throw new Error('No open test dish found');
  return res.rows[0].id as string;
}

afterAll(async () => {
  if (userIds.length > 0) {
    await getPool().query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  }
  await closePool();
});

describe('profile delivery address', () => {
  it('stores the optional address from signup and uses it in the order preview', async () => {
    const email = `address-${Date.now()}-${Math.random()}@example.com`;
    const created = mustOk(
      await signup(
        {
          email,
          password: 'password123',
          profile: {
            city: 'Bengaluru',
            diet: 'nonveg',
            allergens: [],
            address: '  12 MG Road, Indiranagar  ',
          },
        },
        { now: NOW },
      ),
    );
    userIds.push(created.user_id);

    const profile = await getProfile(created.user_id);
    expect(profile?.address_text).toBe('12 MG Road, Indiranagar');
    expect(profile?.address).toBe('12 MG Road, Indiranagar');

    const dishId = await pickOpenDish();
    mustOk(
      await addToCart(created.user_id, { dish_id: dishId, quantity: 1, mode: 'add' }, { now: NOW }),
    );
    const preview = mustOk(await previewOrder(created.user_id, {}, { now: NOW }));
    expect(preview.address).toBe('12 MG Road, Indiranagar');

    const placed = mustOk(await placeOrder(created.user_id, preview.confirmation_id, { now: NOW }));
    expect(placed.order.address).toBe('12 MG Road, Indiranagar');
  });

  it('falls back to the city when the address is blank, and the eval user has no address', async () => {
    const user = await createEvalUser({ diet: 'veg', allergens: [], city: 'Pune' }, { now: NOW });
    userIds.push(user.user_id);
    const initial = await getProfile(user.user_id);
    expect(initial?.address_text).toBeNull();
    expect(initial?.address).toContain('Pune');

    const updated = await updateProfile(
      user.user_id,
      { city: 'Pune', diet: 'veg', allergens: [], address: 'Flat 4, Baner' },
      { now: NOW },
    );
    expect(updated.address_text).toBe('Flat 4, Baner');
    expect(updated.address).toBe('Flat 4, Baner');

    const cleared = await updateProfile(
      user.user_id,
      { city: 'Pune', diet: 'veg', allergens: [], address: '   ' },
      { now: NOW },
    );
    expect(cleared.address_text).toBeNull();
    expect(cleared.address).toContain('Pune');
  });

  it('eval token input and tool inputs never accept an address', () => {
    const parsed = evalUserSchema.parse({
      diet: 'veg',
      city: 'Delhi',
      address: '1 Secret Road',
    } as Record<string, unknown>);
    expect('address' in parsed).toBe(false);

    expect(constraintsSchema.safeParse({ address: '1 Secret Road' }).success).toBe(false);
    expect(addToCartSchema.safeParse({ dish_id: 'D1', quantity: 1, address: '1 Secret Road' }).success).toBe(
      true,
    );
    // The extra key is stripped, so the tool call gets no address.
    const cartInput = addToCartSchema.parse({ dish_id: 'D1', quantity: 1, address: '1 Secret Road' });
    expect('address' in cartInput).toBe(false);
  });
});
