import { strArray } from "../db";
import type { User } from "../db";

export const PEOPLE_PER_PAGE = 50;
const pending =
  "u.disabled = 0 AND NOT EXISTS (SELECT 1 FROM webauthn_credentials k WHERE k.user_id = u.id)";
const filters = {
  all: "1",
  admins: "u.is_admin != 0",
  pending,
  disabled: "u.disabled != 0",
};
export type PeopleFilter = keyof typeof filters;
export type DirectoryCounts = Record<PeopleFilter, number>;

export function peopleHref(filter: PeopleFilter, q = "", page = 1): string {
  const params = new URLSearchParams();
  if (filter !== "all") params.set("filter", filter);
  if (q) params.set("q", q);
  if (page > 1) params.set("page", String(page));
  return params.size ? `/admin/users?${params.toString()}` : "/admin/users";
}

export function personSearchText(user: User, groups: string[]): string {
  return `${user.name} ${user.email} ${groups.join(" ")}`.toLowerCase();
}

const memberships = "FROM group_members m JOIN groups g ON g.id=m.group_id WHERE m.user_id=u.id";

async function matchingIds(db: D1Database, filter: PeopleFilter, term: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT u.id, u.name || ' ' || u.email || ' ' ||
    COALESCE((SELECT group_concat(g.name, ' ' ORDER BY g.name) ${memberships}), '') AS label
    FROM users u WHERE ${filters[filter]} ORDER BY u.created_at, u.id`)
    .all<{ id: string; label: string }>();
  return results.filter((row) => row.label.toLowerCase().includes(term)).map((row) => row.id);
}

export async function peopleDirectory(
  db: D1Database,
  filter: PeopleFilter,
  q: string,
  requested: number,
) {
  const [counts, ids] = await Promise.all([
    db
      .prepare(`SELECT count(*) AS "all", count(*) FILTER (WHERE ${filters.admins}) AS admins,
      count(*) FILTER (WHERE ${pending}) AS pending, count(*) FILTER (WHERE ${filters.disabled}) AS disabled FROM users u`)
      .first<DirectoryCounts>(),
    q ? matchingIds(db, filter, q.toLowerCase()) : null,
  ]);
  if (!counts) throw new Error("Missing directory counts");
  const total = ids?.length ?? counts[filter];
  const page = Math.max(1, Math.min(requested, Math.ceil(total / PEOPLE_PER_PAGE)));
  const offset = (page - 1) * PEOPLE_PER_PAGE;
  const where = ids ? "u.id IN (SELECT value FROM json_each(?3))" : filters[filter];
  const stmt =
    db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM webauthn_credentials k WHERE k.user_id=u.id) AS keys,
    (SELECT json_group_array(g.name ORDER BY g.name) ${memberships}) AS group_names
    FROM users u WHERE ${where} ORDER BY u.created_at, u.id LIMIT ?1 OFFSET ?2`);
  const bound = ids
    ? stmt.bind(PEOPLE_PER_PAGE, 0, JSON.stringify(ids.slice(offset, offset + PEOPLE_PER_PAGE)))
    : stmt.bind(PEOPLE_PER_PAGE, offset);
  const { results } = await bound.all<User & { keys: number; group_names: string }>();
  const rows = results.map((user) => ({ user, groups: strArray(user.group_names) }));
  return { counts, page, total, rows };
}
