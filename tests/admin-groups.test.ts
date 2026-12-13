/**
 * Groups are a tree that Postgres cannot promise is a tree, so the guarantees
 * live in code: no node inside itself, no move that closes a loop, no placement
 * that breaks the depth cap, no two siblings sharing a name — and deleting one
 * must remove a label without deleting an account or orphaning its children.
 *
 * Prisma, the permission guard, audit and client-ip are stubbed; the traversal
 * (`tree.ts`) is real, because the walk is exactly what these tests are about.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const db = vi.hoisted(() => ({
  userGroup: {
    findUnique: vi.fn(async (_a?: any) => null as any),
    findFirst: vi.fn(async () => null as any),
    findMany: vi.fn(async () => [] as any[]),
    create: vi.fn(async (a: any) => ({ id: 'g-new', createdAt: new Date(), updatedAt: new Date(), parent: null, ...a.data })),
    update: vi.fn(async (a: any) => ({ id: a.where.id, createdAt: new Date(), updatedAt: new Date(), parent: null, ...a.data })),
    updateMany: vi.fn(async () => ({ count: 0 })),
    delete: vi.fn(async () => ({ id: 'x' })),
    count: vi.fn(async () => 0),
    groupBy: vi.fn(async () => [] as any[]),
  },
  groupMember: {
    findMany: vi.fn(async () => [] as any[]),
    findFirst: vi.fn(async () => null as any),
    count: vi.fn(async () => 0),
    groupBy: vi.fn(async () => [] as any[]),
    deleteMany: vi.fn(async () => ({ count: 0 })),
    delete: vi.fn(async () => ({ id: 'x' })),
    upsert: vi.fn(async (a: any) => a.create ?? {}),
  },
  user: { findMany: vi.fn(async () => [] as any[]) },
  $transaction: vi.fn(async (arg: any) => (typeof arg === 'function' ? arg(db) : arg)),
}));

vi.mock('@/infrastructure/db/prisma', () => ({ prisma: db }));
vi.mock('@/features/auth/http-guards', () => ({
  requirePermission: vi.fn(async () => ({ userId: 'admin-1', email: 'ops@tirbeo.com' })),
}));
vi.mock('@/features/security/audit', () => ({ createAuditEvent: vi.fn(async () => {}) }));
vi.mock('@/shared/client-ip', () => ({ clientIpOrUnknown: () => '203.0.113.7' }));

import { createGroup, updateGroup, deleteGroup, addMembers } from '@/features/admin/groups';

function req(body: unknown): NextRequest {
  return new NextRequest('http://api.test/admin/groups', { method: 'POST', body: JSON.stringify(body) });
}
function getReq(url: string): NextRequest {
  return new NextRequest(url, { method: 'GET' });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.userGroup.findUnique.mockResolvedValue(null);
  db.userGroup.findFirst.mockResolvedValue(null);
  db.userGroup.findMany.mockResolvedValue([]);
  db.userGroup.groupBy.mockResolvedValue([]);
  db.userGroup.count.mockResolvedValue(0);
  db.groupMember.upsert.mockImplementation(async (a: any) => a.create ?? {});
  db.groupMember.count.mockResolvedValue(0);
  db.groupMember.groupBy.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
});

describe('createGroup', () => {
  it('refuses a name already taken at that level', async () => {
    db.userGroup.findFirst.mockResolvedValue({ id: 'other', name: 'Beta' });
    const res = await createGroup(req({ name: 'beta' }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already a group/i);
    expect(db.userGroup.create).not.toHaveBeenCalled();
  });

  it('refuses a parent that does not exist', async () => {
    db.userGroup.findUnique.mockResolvedValue(null);
    const res = await createGroup(req({ name: 'Child', parentId: 'ghost' }));
    expect(res.status).toBe(404);
    expect(db.userGroup.create).not.toHaveBeenCalled();
  });

  it('creates a top-level group when the name is free', async () => {
    db.userGroup.findFirst.mockResolvedValue(null);
    const res = await createGroup(req({ name: 'New Set' }));
    expect(res.status).toBe(201);
    expect(db.userGroup.create).toHaveBeenCalled();
  });
});

describe('updateGroup — moving a group', () => {
  it('refuses to place a group inside its own descendant (a cycle)', async () => {
    // existing group g1 under root; proposed parent p1, whose ancestor chain
    // climbs back to g1 — i.e. p1 is already inside g1.
    db.userGroup.findUnique.mockImplementation(async (a: any) => {
      if (a.where.id === 'g1') return { id: 'g1', name: 'A', description: null, parentId: null };
      return { id: a.where.id, parentId: a.where.id === 'p1' ? 'g1' : null };
    });
    const res = await updateGroup(req({ parentId: 'p1' }), 'g1');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/contain each other|loops back/i);
    expect(db.userGroup.update).not.toHaveBeenCalled();
  });

  it('refuses a self-parent outright', async () => {
    db.userGroup.findUnique.mockResolvedValue({ id: 'g1', name: 'A', description: null, parentId: null });
    const res = await updateGroup(req({ parentId: 'g1' }), 'g1');
    expect(res.status).toBe(400);
    expect(db.userGroup.update).not.toHaveBeenCalled();
  });
});

describe('deleteGroup', () => {
  it('removes memberships but adopts child groups rather than deleting them', async () => {
    db.userGroup.findUnique.mockResolvedValue({ id: 'g1', name: 'A', parentId: 'root-p' });
    db.groupMember.count.mockResolvedValue(3);
    db.userGroup.count.mockResolvedValue(2);
    const res = await deleteGroup(getReq('http://api.test/admin/groups/g1'), 'g1');
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, membershipsRemoved: 3, childGroupsAdopted: 2 });
    expect(db.groupMember.deleteMany).toHaveBeenCalledWith({ where: { groupId: 'g1' } });
    // children re-point to the deleted group's own parent, not vanish
    expect(db.userGroup.updateMany).toHaveBeenCalledWith({
      where: { parentId: 'g1' },
      data: { parentId: 'root-p' },
    });
  });

  it('says 404 for a group that is not there', async () => {
    db.userGroup.findUnique.mockResolvedValue(null);
    const res = await deleteGroup(getReq('http://api.test/admin/groups/nope'), 'nope');
    expect(res.status).toBe(404);
  });
});

describe('addMembers', () => {
  it('reports unknown accounts instead of silently skipping them', async () => {
    db.userGroup.findUnique.mockResolvedValue({ id: 'g1', name: 'A' });
    db.user.findMany.mockResolvedValue([{ id: 'u-real' }]);
    const res = await addMembers(req({ userIds: ['u-real', 'u-stale'] }), 'g1');
    const body = await res.json();
    expect(body.unknownUsers).toEqual(['u-stale']);
    expect(body.added).toBe(1);
  });

  it('refuses to nest a group inside itself', async () => {
    db.userGroup.findUnique.mockResolvedValue({ id: 'g1', name: 'A' });
    const res = await addMembers(req({ groupIds: ['g1'] }), 'g1');
    const body = await res.json();
    expect(body.refused[0].reason).toMatch(/this group/i);
    expect(body.added).toBe(0);
  });
});
