// TableTrack state model, shared by the server (which enforces it) and the browser (which only
// uses it for labels and for disabling actions that cannot succeed).

export const ITEM_STATES = ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP', 'DELIVERED',
  'DISPUTED', 'UNAVAILABLE', 'CANCELLED', 'VOIDED'];
export const ACTIVE_STATES = ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP'];
export const KITCHEN_STATES = ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY'];
export const NOT_BILLED = ['UNAVAILABLE', 'CANCELLED', 'VOIDED'];

/** Legal item transitions. `reason`: a reason text is required. MANAGER and OWNER inherit COOK and WAITER. */
export const TRANSITIONS = {
  'SUBMITTED>ACKNOWLEDGED': { roles: ['COOK'] },
  'SUBMITTED>PREPARING':    { roles: ['COOK'] },
  'ACKNOWLEDGED>PREPARING': { roles: ['COOK'] },
  'PREPARING>READY':        { roles: ['COOK'] },
  'READY>PREPARING':        { roles: ['COOK'], reason: true },
  'READY>PICKED_UP':        { roles: ['WAITER'] },
  'PICKED_UP>READY':        { roles: ['WAITER'], reason: true },
  'PICKED_UP>DELIVERED':    { roles: ['WAITER'] },
  'DELIVERED>DISPUTED':     { roles: ['GUEST', 'WAITER'] },
  'DISPUTED>DELIVERED':     { roles: ['MANAGER'], reason: true },
  'DISPUTED>VOIDED':        { roles: ['MANAGER'], reason: true },
  'SUBMITTED>UNAVAILABLE':  { roles: ['COOK'], reason: true },
  'ACKNOWLEDGED>UNAVAILABLE': { roles: ['COOK'], reason: true },
  'PREPARING>UNAVAILABLE':  { roles: ['COOK'], reason: true },
  'SUBMITTED>CANCELLED':    { roles: ['GUEST', 'WAITER'] },
  'ACKNOWLEDGED>VOIDED':    { roles: ['MANAGER'], reason: true },
  'PREPARING>VOIDED':       { roles: ['MANAGER'], reason: true },
  'READY>VOIDED':           { roles: ['MANAGER'], reason: true },
  'PICKED_UP>VOIDED':       { roles: ['MANAGER'], reason: true },
};

export function transitionRule(from, to, role) {
  const rule = TRANSITIONS[from + '>' + to];
  if (!rule) return null;
  if (rule.roles.includes(role)) return rule;
  if ((role === 'MANAGER' || role === 'OWNER') && rule.roles.some((r) => r !== 'GUEST')) return rule;
  return null;
}

/** Order status is derived from its items and never stored from a client. */
export function deriveOrderStatus(states) {
  const has = (s) => states.includes(s);
  const active = states.filter((s) => ACTIVE_STATES.includes(s)).length;
  if (has('DISPUTED')) return 'BERMASALAH';
  if (active === 0) return has('DELIVERED') ? 'SELESAI_DIANTAR' : 'DIBATALKAN';
  if (states.every((s) => s === 'SUBMITTED')) return 'MENUNGGU_DAPUR';
  return has('DELIVERED') ? 'SEBAGIAN_DIANTAR' : 'DIPROSES';
}

export const ORDER_STATUS_LABEL = {
  MENUNGGU_DAPUR: 'Menunggu dapur', DIPROSES: 'Diproses', SEBAGIAN_DIANTAR: 'Sebagian diantar',
  BERMASALAH: 'Ada laporan', SELESAI_DIANTAR: 'Semua diantar', DIBATALKAN: 'Dibatalkan',
};

/**
 * Lateness of an active item from server timestamps (ms). Returns { stage, overSec } or null.
 * Targets come from restaurant settings and the item's station.
 */
export function lateness(item, now, t) {
  const s = (ms) => Math.floor(ms / 1000);
  switch (item.state) {
    case 'SUBMITTED': return { stage: 'ack', overSec: s(now - item.submitted_at) - t.ack_target_sec };
    case 'ACKNOWLEDGED':
    case 'PREPARING': return { stage: 'ready', overSec: s(now - item.submitted_at) - item.ready_target_sec };
    case 'READY': return { stage: 'pickup', overSec: s(now - item.ready_at) - t.pickup_target_sec };
    case 'PICKED_UP': return { stage: 'delivery', overSec: s(now - item.picked_up_at) - t.delivery_target_sec };
    default: return null;
  }
}

export function connectionOf(lastSeenMs, now) {
  if (!lastSeenMs) return 'DISCONNECTED';
  const age = (now - lastSeenMs) / 1000;
  return age <= 15 ? 'CONNECTED' : age <= 60 ? 'UNSTABLE' : 'DISCONNECTED';
}

/** One server state, four audiences. */
export const LABELS = {
  SUBMITTED:    { kitchen: 'BARU', waiter: 'Dapur · belum diterima', guest: 'Menunggu dapur', manager: 'Belum diakui' },
  ACKNOWLEDGED: { kitchen: 'DITERIMA', waiter: 'Dapur', guest: 'Diterima dapur', manager: 'Antre' },
  PREPARING:    { kitchen: 'DIPROSES', waiter: 'Dapur', guest: 'Sedang disiapkan', manager: 'Diproses' },
  READY:        { kitchen: 'SIAP DIAMBIL', waiter: 'Siap ambil', guest: 'Siap diantar', manager: 'Siap diambil' },
  PICKED_UP:    { kitchen: 'Diambil', waiter: 'Dibawa', guest: 'Sedang diantar', manager: 'Dalam perjalanan' },
  DELIVERED:    { kitchen: 'Diantar', waiter: 'Diantar', guest: 'Sudah diantar', manager: 'Diantar' },
  DISPUTED:     { kitchen: 'Dilaporkan', waiter: 'Laporan item', guest: 'Dilaporkan · sedang dicek', manager: 'Laporan item' },
  UNAVAILABLE:  { kitchen: 'TIDAK TERSEDIA', waiter: 'Tidak tersedia', guest: 'Tidak tersedia', manager: 'Tidak tersedia' },
  CANCELLED:    { kitchen: 'Dibatalkan', waiter: 'Dibatalkan', guest: 'Dibatalkan', manager: 'Dibatalkan' },
  VOIDED:       { kitchen: 'Dibatalkan', waiter: 'Dibatalkan', guest: 'Dibatalkan', manager: 'Void' },
};
export const label = (state, audience) => (LABELS[state] || {})[audience] || state;

export const OCCUPANCY_LABEL = { VACANT: 'Kosong', OCCUPIED: 'Terisi', CLEANING: 'Dibersihkan', RESERVED: 'Dipesan', OUT_OF_SERVICE: 'Nonaktif' };

export const INCIDENT_FLOW = {
  NEW: ['ACKNOWLEDGED', 'ASSIGNED', 'ESCALATED', 'RESOLVED'],
  ACKNOWLEDGED: ['ASSIGNED', 'ESCALATED', 'RESOLVED'],
  ASSIGNED: ['ESCALATED', 'RESOLVED', 'ASSIGNED'],
  ESCALATED: ['ASSIGNED', 'RESOLVED'],
  RESOLVED: ['ACKNOWLEDGED'],
};
export const INCIDENT_STATE_LABEL = { NEW: 'Baru', ACKNOWLEDGED: 'Diakui', ASSIGNED: 'Ditugaskan', ESCALATED: 'Dieskalasi', RESOLVED: 'Selesai' };
export const INCIDENT_KIND_LABEL = {
  DEVICE_DISCONNECTED: 'Perangkat terputus', ITEM_DELAYED: 'Item terlambat', ITEM_REPORTED_MISSING: 'Item dilaporkan belum diterima',
  ITEM_UNAVAILABLE: 'Item tidak tersedia', KITCHEN_PROBLEM: 'Masalah dapur', MANAGER_ASSIST: 'Dapur memanggil manajer',
  ORDER_PROBLEM: 'Masalah pesanan', PICKUP_DISCREPANCY: 'Selisih pengambilan', SESSION_EXPIRED: 'Sesi meja kedaluwarsa',
  ACCOUNT_LOCKED: 'Akun terkunci',
};
export const REQUEST_KIND_LABEL = { CALL_WAITER: 'Panggil pelayan', CUTLERY: 'Alat makan / mangkuk', BILL: 'Minta tagihan', OTHER: 'Lainnya' };

/** A duration never looks like a clock time. TV: whole minutes. Tablet/phone: m:ss under 10 min. */
export function fmtDuration(sec, mode = 'tablet') {
  const v = Math.max(0, Math.floor(sec));
  if (mode === 'tv') return v < 60 ? '<1 mnt' : `${Math.floor(v / 60)} mnt`;
  return v >= 600 ? `${Math.floor(v / 60)} mnt` : `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`;
}
