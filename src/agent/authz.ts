/**
 * RBAC。principal → 役割 → 権限を config/rbac.yaml から引く。
 * principal は起動した側が名乗るもので、ここでは認証しない（docs/security-throughput-plan.md S3）。
 */
import { userInfo } from "node:os";
import type { Permission, RbacConfig, RunRecord } from "../harness/types.ts";
import { AgentError } from "./contract.ts";

export type Actor = {
  id: string;
  role: string;
  permissions: ReadonlySet<Permission>;
  maxRunsPerHour: number | null;
};

/** pi のツール（モデルが呼ぶ）の principal。 */
export const AGENT_PRINCIPAL = "agent";

export function actorFor(rbac: RbacConfig, id: string): Actor {
  const policy = rbac.principals[id] ?? rbac.default;
  return { id, role: policy.role, permissions: new Set(rbac.roles[policy.role] ?? []), maxRunsPerHour: policy.max_runs_per_hour };
}

/** 人が打つ入口（CLI・pi のスラッシュコマンド）の principal: BRAINSTORM_PRINCIPAL、なければ OS のユーザ名。 */
export function humanPrincipal(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.BRAINSTORM_PRINCIPAL?.trim();
  if (named) return named;
  try {
    return userInfo().username || "local";
  } catch {
    return "local";
  }
}

export function authorize(actor: Actor, permission: Permission): void {
  if (!actor.permissions.has(permission)) {
    throw new AgentError("forbidden", `principal "${actor.id}" (role ${actor.role}) lacks the "${permission}" permission; see config/rbac.yaml`, {
      details: { principal: actor.id, role: actor.role, permission },
    });
  }
}

const HOUR_MS = 3_600_000;

/** 直近 1 時間にこの principal が始めた run の数が上限に達していれば quota_exceeded。 */
export function checkRunQuota(actor: Actor, runs: readonly RunRecord[], now: Date): void {
  if (actor.maxRunsPerHour === null) return;
  const since = now.getTime() - HOUR_MS;
  const recent = runs.filter((r) => r.actor === actor.id && Date.parse(r.ts) > since).length;
  if (recent >= actor.maxRunsPerHour) {
    throw new AgentError("quota_exceeded", `principal "${actor.id}" started ${recent} runs in the last hour (limit ${actor.maxRunsPerHour}); try again later`, {
      details: { principal: actor.id, runs_last_hour: recent, limit: actor.maxRunsPerHour },
    });
  }
}
