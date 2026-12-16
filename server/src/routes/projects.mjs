// Cloud projects, team membership, and entity synchronization routes.

import crypto from 'node:crypto';
import { withTransaction } from '../db.mjs';
import { normalizePhone } from '../sms.mjs';
import { pullEntities, pushEntities } from '../sync.mjs';
import { body, send } from '../http.mjs';
import { currentPlan } from '../billing/plans.mjs';

const now = () => new Date();
const uuid = () => crypto.randomUUID();

export async function member(db, projectId, userId) {
  const result = await db.query(
    'SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2',
    [projectId, userId],
  );
  return result.rows[0]?.role ?? null;
}

function canWrite(role) {
  return role === 'owner' || role === 'editor';
}

export async function requireMember(db, projectId, userId, write = false) {
  const role = await member(db, projectId, userId);
  if (!role || (write && !canWrite(role))) {
    throw Object.assign(new Error('没有该项目的访问权限。'), { status: 403 });
  }
  return role;
}

/** The plan of the project's owner; its storage and member limits hold for the whole project. */
export async function ownerPlan(db, projectId) {
  const result = await db.query('SELECT owner_id FROM projects WHERE id = $1', [projectId]);
  const ownerId = result.rows[0]?.owner_id;
  if (!ownerId) throw Object.assign(new Error('项目不存在。'), { status: 404 });
  return { ownerId, plan: (await currentPlan(db, ownerId)).plan };
}

/** Handles `/v1/projects`, members, and entity sync; returns false for other paths (including project blobs). */
export async function handleProjects(request, response, { config, db }, path, url, user) {
  if (request.method === 'POST' && path === '/v1/projects') {
    const input = await body(request, 16_384);
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 160)
      throw Object.assign(new Error('项目名称无效。'), { status: 400 });
    // Publishing a local project keeps its id so its files and records stay linked.
    const id = input.id === undefined ? uuid() : String(input.id);
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(id))
      throw Object.assign(new Error('项目标识无效。'), { status: 400 });
    const taken = await db.query('SELECT owner_id FROM projects WHERE id = $1', [id]);
    if (taken.rows[0]) {
      if (taken.rows[0].owner_id !== user.sub)
        throw Object.assign(new Error('项目标识已被使用。'), { status: 409 });
      const mine = await db.query(
        `SELECT id, name, owner_id AS "ownerId", created_at AS "createdAt", updated_at AS "updatedAt",
                change_seq AS "changeSeq", 'owner' AS role FROM projects WHERE id = $1`,
        [id],
      );
      send(response, 200, { ...mine.rows[0], changeSeq: Number(mine.rows[0].changeSeq) });
      return true;
    }
    const timestamp = now().toISOString();
    const project = {
      id,
      name,
      ownerId: user.sub,
      role: 'owner',
      createdAt: timestamp,
      updatedAt: timestamp,
      changeSeq: 0,
    };
    await withTransaction(db, async (client) => {
      await client.query('INSERT INTO projects(id, name, owner_id) VALUES ($1, $2, $3)', [
        project.id,
        name,
        user.sub,
      ]);
      await client.query(
        "INSERT INTO project_members(project_id, user_id, role) VALUES ($1, $2, 'owner')",
        [project.id, user.sub],
      );
    });
    send(response, 201, project);
    return true;
  }
  if (request.method === 'GET' && path === '/v1/projects') {
    const result = await db.query(
      `SELECT p.id, p.name, p.owner_id AS "ownerId", p.created_at AS "createdAt", p.updated_at AS "updatedAt",
              p.change_seq AS "changeSeq", m.role
         FROM projects p JOIN project_members m ON m.project_id = p.id
        WHERE m.user_id = $1 ORDER BY p.updated_at DESC`,
      [user.sub],
    );
    send(response, 200, {
      projects: result.rows.map((row) => ({ ...row, changeSeq: Number(row.changeSeq) })),
    });
    return true;
  }
  const projectMatch = path.match(/^\/v1\/projects\/([^/]+)(?:\/(.*))?$/);
  if (!projectMatch) return false;
  const projectId = projectMatch[1];
  const suffix = projectMatch[2] ?? '';
  if (request.method === 'GET' && suffix === 'members') {
    await requireMember(db, projectId, user.sub);
    const result = await db.query(
      `SELECT u.id, u.phone, COALESCE(u.nickname, '') AS name, m.role, m.created_at AS "createdAt", FALSE AS pending
         FROM project_members m JOIN users u ON u.id = m.user_id
        WHERE m.project_id = $1
        UNION ALL
       SELECT 'invite:' || i.phone, i.phone, '', i.role, i.created_at AS "createdAt", TRUE AS pending
         FROM project_invitations i
        WHERE i.project_id = $1
        ORDER BY "createdAt"`,
      [projectId],
    );
    send(response, 200, { members: result.rows });
    return true;
  }
  if (request.method === 'POST' && suffix === 'members') {
    await requireMember(db, projectId, user.sub, true);
    const currentRole = await member(db, projectId, user.sub);
    if (currentRole !== 'owner')
      throw Object.assign(new Error('只有项目所有者可以管理成员。'), { status: 403 });
    const input = await body(request, 16_384);
    const phone = normalizePhone(input.phone);
    const role = ['editor', 'reviewer', 'viewer'].includes(input.role) ? input.role : 'viewer';
    const target = await db.query('SELECT id FROM users WHERE phone = $1', [phone]);
    if (target.rows[0]?.id === user.sub) {
      throw Object.assign(new Error('你已经是该项目成员。'), { status: 409 });
    }
    // Members and open invitations count, the owner included; changing a role does not.
    const { plan } = await ownerPlan(db, projectId);
    if (plan.maxMembers !== null) {
      const counted = await db.query(
        `SELECT (SELECT COUNT(*) FROM project_members WHERE project_id = $1)
              + (SELECT COUNT(*) FROM project_invitations WHERE project_id = $1) AS people,
                EXISTS(SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2)
             OR EXISTS(SELECT 1 FROM project_invitations WHERE project_id = $1 AND phone = $3) AS listed`,
        [projectId, target.rows[0]?.id ?? null, phone],
      );
      const { people, listed } = counted.rows[0];
      if (!listed && Number(people) >= plan.maxMembers)
        throw Object.assign(
          new Error(
            `当前套餐每个项目最多 ${plan.maxMembers} 人（含所有者和未接受的邀请），升级套餐后可以邀请更多成员。`,
          ),
          { status: 403, code: 'member_limit' },
        );
    }
    if (target.rows[0]) {
      await db.query(
        `INSERT INTO project_members(project_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [projectId, target.rows[0].id, role],
      );
      await db.query('DELETE FROM project_invitations WHERE project_id = $1 AND phone = $2', [
        projectId,
        phone,
      ]);
      send(response, 200, { ok: true, pending: false });
      return true;
    }
    await db.query(
      `INSERT INTO project_invitations(project_id, phone, role, invited_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, phone) DO UPDATE SET role = EXCLUDED.role,
         invited_by = EXCLUDED.invited_by, created_at = NOW()`,
      [projectId, phone, role, user.sub],
    );
    send(response, 200, { ok: true, pending: true });
    return true;
  }
  if (request.method === 'DELETE' && suffix.startsWith('members/')) {
    const role = await requireMember(db, projectId, user.sub);
    const target = decodeURIComponent(suffix.slice('members/'.length));
    if (target === user.sub) {
      if (role === 'owner')
        throw Object.assign(new Error('项目所有者不能退出项目。'), { status: 409 });
    } else if (role !== 'owner') {
      throw Object.assign(new Error('只有项目所有者可以管理成员。'), { status: 403 });
    }
    if (target.startsWith('invite:')) {
      await db.query('DELETE FROM project_invitations WHERE project_id = $1 AND phone = $2', [
        projectId,
        target.slice('invite:'.length),
      ]);
    } else {
      await db.query(
        "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 AND role <> 'owner'",
        [projectId, target],
      );
    }
    send(response, 200, { ok: true });
    return true;
  }
  if (request.method === 'GET' && suffix === 'entities') {
    await requireMember(db, projectId, user.sub);
    send(
      response,
      200,
      await pullEntities(
        db,
        projectId,
        Number(url.searchParams.get('since') ?? 0),
        Number(url.searchParams.get('limit') ?? 500),
        url.searchParams.get('domains'),
      ),
    );
    return true;
  }
  if (request.method === 'POST' && suffix === 'entities') {
    const role = await requireMember(db, projectId, user.sub);
    const input = await body(request, 8 * 1024 * 1024);
    send(
      response,
      200,
      await withTransaction(db, (client) =>
        pushEntities(client, projectId, user.sub, role, input, {
          allowAheadRevision: config?.sync?.allowAheadRevision === true,
        }),
      ),
    );
    return true;
  }
  return false;
}
