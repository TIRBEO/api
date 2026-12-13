/**
 * Org units share groups' tree discipline (no self-parent, no cycles, a depth
 * cap) but differ where it matters: a unit is a real place an account lives, so
 * deleting one that still holds accounts or children is refused outright rather
 * than adopted up — and moving accounts in/out reports which ids were stale.
 *
 * Prisma, the guard, audit and client-ip are stubbed; the traversal is real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const db = vi.hoisted(() => ({
  orgUnit: {
    findUnique: vi.fn(async (_a?: any) => null as any),
    findFirst: vi.fn(async () => null as any),
    findMany: vi.fn(async () => [] as any[]),
    create: vi.fn(async (a: any) => ({ id: 'u-new', createdAt: new Date(), updatedAt: new Date(), parent: null, ...a.data })),
    update: vi.fn(async (a: any) => ({ id: a.where.id, createdAt: new Date(), updatedAt: new Date(), parent: null, ...a.data })),
    delete: vi.fn(async () => ({ id: 'x' })),
    count: vi.fn(async () => 0),
    groupBy: vi.fn(async () => [] as any[]),
  },
  user: {
    findMany: vi.fn(async () => [] as any[]),
    count: vi.fn(async () => 0),
    updateMany: vi.fn(async () => ({ count: 0 })),
    groupBy: vi.fn(async () => [] as any[]),
  },
  $transaction: vi.fn(async (arg: any) => (typeof arg === 'function' ? arg(db) : arg)),
}));

vi.mock('@/infrastructure/db/prisma', () => ({ prisma: db }));
vi.mock('@/features/auth/http-guards', () => ({
  requirePermission: vi.fn(async () => ({ userId: 'admin-1', email: 'ops@tirbeo.com' })),
}));
vi.mock('@/features/security/audit', () => ({ createAuditEvent: vi.fn(async () => {}) }));
vi.mock('@/shared/client-ip', () => ({ clientIpOrUnknown: () => '203.0.113.7' }));

import { deleteOrgUnit, updateOrgUnit, assignAccounts } from '@/features/admin/orgUnits';

function req(body: unknown): NextRequest {
  return new NextRequest('http://api.test/admin/org-units/u1', { method: 'POST', body: JSON.stringify(body) });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.orgUnit.findUnique.mockResolvedValue(null);
  db.orgUnit.findFirst.mockResolvedValue(null);
  db.orgUnit.findMany.mockResolvedValue([]);
  db.orgUnit.count.mockResolvedValue(0);
  db.orgUnit.groupBy.mockResolvedValue([]);
  db.user.count.mockResolvedValue(0);
  db.user.findMany.mockResolvedValue([]);
});

describe('deleteOrgUnit', () => {
  it('refuses to delete a unit that still has accounts beneath it', async () => {
    db.orgUnit.findUnique.mockResolvedValue({ id: 'u1', name: 'Berlin' });
    db.user.count.mockResolvedValue(4);
    db.orgUnit.count.mockResolvedValue(0);
    const res = await deleteOrgUnit(req({}), 'u1');
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.accounts).toBe(4);
    expect(body.error).toMatch(/4 account/);
    expect(db.orgUnit.delete).not.toHaveBeenCalled();
  });

  it('deletes an empty unit', async () => {
    db.orgUnit.findUnique.mockResolvedValue({ id: 'u1', name: 'Berlin' });
    db.user.count.mockResolvedValue(0);
    db.orgUnit.count.mockResolvedValue(0);
    const res = await deleteOrgUnit(req({}), 'u1');
    expect(res.status).toBe(200);
    expect(db.orgUnit.delete).toHaveBeenCalledWith({ where: { id: 'u1' } });
  });
});

describe('updateOrgUnit — moving a unit', () => {
  it('refuses a self-parent', async () => {
    db.orgUnit.findUnique.mockResolvedValue({ id: 'u1', name: 'A', description: null, parentId: null });
    const res = await updateOrgUnit(req({ parentId: 'u1' }), 'u1');
    expect(res.status).toBe(400);
    expect(db.orgUnit.update).not.toHaveBeenCalled();
  });

  it('refuses to move a unit inside its own descendant', async () => {
    db.orgUnit.findUnique.mockImplementation(async (a: any) => {
      if (a.where.id === 'u1') return { id: 'u1', name: 'A', description: null, parentId: null };
      // proposed parent c1 sits under u1 already → moving u1 into c1 loops
      return { id: a.where.id, parentId: a.where.id === 'c1' ? 'u1' : null };
    });
    const res = await updateOrgUnit(req({ parentId: 'c1' }), 'u1');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/contain each other|loops back/i);
    expect(db.orgUnit.update).not.toHaveBeenCalled();
  });
});

describe('assignAccounts', () => {
  it('moves known accounts and reports the stale ids', async () => {
    db.orgUnit.findUnique.mockResolvedValue({ id: 'u1', name: 'Berlin' });
    db.user.findMany.mockResolvedValue([{ id: 'real', email: 'r@x.io', orgUnitId: null }]);
    const res = await assignAccounts(req({ userIds: ['real', 'ghost'] }), 'u1');
    const body = await res.json();
    expect(body.unknown).toEqual(['ghost']);
    expect(body.moved ?? body.accountsMoved ?? body.ok).toBeTruthy();
    expect(db.user.updateMany).toHaveBeenCalled();
  });

  it('says 404 for a unit that is not there', async () => {
    db.orgUnit.findUnique.mockResolvedValue(null);
    const res = await assignAccounts(req({ userIds: ['a'] }), 'nope');
    expect(res.status).toBe(404);
  });
});
