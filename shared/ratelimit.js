// 访问频率封锁：滑动窗口计数 + 封锁状态机。纯函数，可在 Node 中单测。
//
// 语义（以默认预设为例：30 分钟 / 10 次 / 封锁 15 分钟）：
//   - 每次"通过闸门"的访问记一个时间戳，按主域分开统计；
//   - 窗口内已记满 10 次时，第 11 次访问不再给验证码，直接进入封锁态；
//   - 封锁态下要么等满 15 分钟，要么输入长验证码立即解封；
//   - 解封后清空访问记录，重新计数。
//
// 用滑动窗口而不是固定窗口：固定窗口在边界上可以"卡点"刷两次额度
// （比如 29 分 59 秒访问 10 次，过了 30 分整立刻再来 10 次）。

export const DEFAULT_RATE = {
  enabled: true,
  windowMinutes: 30,
  maxVisits: 10,
  lockMinutes: 15,
};

/** 单个站点的历史最多留这么多条，防止 storage 无限膨胀。 */
export const MAX_HISTORY = 500;

/** 剔掉窗口外的记录，按时间升序返回。 */
export function pruneVisits(visits, now, windowMinutes) {
  const cutoff = now - Math.max(0, windowMinutes) * 60000;
  return (Array.isArray(visits) ? visits : [])
    .filter((ts) => Number.isFinite(ts) && ts > cutoff)
    .sort((a, b) => a - b)
    .slice(-MAX_HISTORY);
}

/**
 * 判定某站点此刻的闸门状态。
 * @returns {{locked: boolean, reason: 'locked'|'quota'|'ok', remainMs: number, lockUntil: number, visits: number[]}}
 *   reason='quota' 表示"这次访问刚好撞上超限"，调用方需要把返回的 lockUntil 落盘。
 */
export function gateStatus(state, rate, now) {
  const visits = pruneVisits(state?.visits, now, rate.windowMinutes);
  const lockUntil = Number(state?.lockUntil) || 0;

  if (lockUntil > now) {
    return { locked: true, reason: 'locked', remainMs: lockUntil - now, lockUntil, visits };
  }
  if (rate.enabled && visits.length >= Math.max(1, rate.maxVisits)) {
    const lockMs = Math.max(0, rate.lockMinutes) * 60000;
    return { locked: true, reason: 'quota', remainMs: lockMs, lockUntil: now + lockMs, visits };
  }
  return { locked: false, reason: 'ok', remainMs: 0, lockUntil: 0, visits };
}

/** 记一次访问。过期的锁顺手清掉，避免留下没意义的时间戳。 */
export function recordVisit(state, now, rate) {
  const visits = pruneVisits(state?.visits, now, rate.windowMinutes);
  const lockUntil = Number(state?.lockUntil) || 0;
  return {
    lockUntil: lockUntil > now ? lockUntil : 0,
    visits: [...visits, now].slice(-MAX_HISTORY),
  };
}

/** 解封：锁和计数一起清空，重新给满额度。 */
export function unlockState() {
  return { lockUntil: 0, visits: [] };
}

/** 毫秒 -> mm:ss。 */
export function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
}
