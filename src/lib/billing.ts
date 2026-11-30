import type { Charge, DB, House, Payment, Person, Relation, Who } from './types';
import { addDays, addMonths, capitalize, dueDateFor, money, periodLabel, periodOf, round2 } from './dates';

export const houseLabel = (h: House) => `Polígono ${h.poligono}, Lote ${h.lote}`;

/** "A-12" → "Polígono A, Lote 12", sin leer la casa (el vigilante no tiene acceso a los datos de residentes). */
export const houseIdLabel = (id: string) => id.replace(/^(.+)-(\d+)$/, 'Polígono $1, Lote $2');

/** Código corto de la casa: Polígono C, Lote 14 → "C14". */
export const houseCode = (h: { id: string }) => h.id.replace('-', '');

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * ¿La búsqueda encuentra esta casa? Por código ("C14", "c-14", "C 14"; "C1" ya muestra C1 y C10–C19),
 * por "Polígono C, Lote 14" o por el nombre del propietario o inquilino.
 */
export function houseMatches(h: House, term: string): boolean {
  const t = norm(term.trim());
  if (!t) return true;
  if (norm(houseCode(h)).startsWith(t.replace(/[\s\-_.]/g, ''))) return true;
  return [houseLabel(h), h.owner.name, h.tenant?.name ?? ''].some((s) => norm(s).includes(t));
}

/** Orden natural: Polígono A lote 1, 2, …, 10; después Polígono B. */
export const compareHouses = (a: House, b: House) => a.poligono.localeCompare(b.poligono) || a.lote - b.lote;

export const feeFor = (db: DB, h: House) => h.customFee ?? db.config.fee;

export const pendingOf = (c: Charge) => round2(c.amount - c.paid);

export type ChargeStatus = 'pagado' | 'pendiente' | 'vencido' | 'parcial';

export function chargeStatus(c: Charge, today: string): ChargeStatus {
  if (pendingOf(c) <= 0) return 'pagado';
  if (c.dueDate < today) return 'vencido';
  return c.paid > 0 ? 'parcial' : 'pendiente';
}

export function chargesOf(db: DB, houseId: string): Charge[] {
  return db.charges
    .filter((c) => c.houseId === houseId)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.kind.localeCompare(b.kind));
}

export function openChargesOf(db: DB, houseId: string): Charge[] {
  return chargesOf(db, houseId).filter((c) => pendingOf(c) > 0);
}

export function overdueChargesOf(db: DB, houseId: string, today: string): Charge[] {
  return openChargesOf(db, houseId).filter((c) => c.dueDate < today);
}

export function houseDebt(db: DB, houseId: string): number {
  return round2(openChargesOf(db, houseId).reduce((s, c) => s + pendingOf(c), 0));
}

export function overdueDebt(db: DB, houseId: string, today: string): number {
  return round2(overdueChargesOf(db, houseId, today).reduce((s, c) => s + pendingOf(c), 0));
}

export function recipients(h: House, who: Who): { relation: Relation; person: Person }[] {
  const out: { relation: Relation; person: Person }[] = [];
  if (who === 'owner' || who === 'both' || !h.tenant) out.push({ relation: 'owner', person: h.owner });
  if ((who === 'tenant' || who === 'both') && h.tenant) out.push({ relation: 'tenant', person: h.tenant });
  return out;
}

/** "DUI 01234567-8 · Placa P123-456": lo que el vigilante debe verificar. */
export function visitId(v: { dui: string; plate?: string }): string {
  return [v.dui && `DUI ${v.dui}`, v.plate && `Placa ${v.plate}`].filter(Boolean).join(' · ');
}

export function canCreateVisits(h: House, relation: Relation): boolean {
  if (!h.tenant) return relation === 'owner';
  return h.visitorCodeBy === 'both' || h.visitorCodeBy === relation;
}

/**
 * Tareas automáticas: crea los cargos mensuales hasta el mes actual y aplica los saldos a favor.
 */
export function runAutomations(db: DB, today: string): DB {
  const current = periodOf(today);
  const charges = [...db.charges];
  const credits = { ...db.credits };
  const exists = new Set(charges.filter((c) => c.kind === 'monthly').map((c) => `${c.houseId}|${c.period}`));

  for (let p = db.config.startPeriod; p <= current; p = addMonths(p, 1)) {
    for (const h of db.houses) {
      if (exists.has(`${h.id}|${p}`)) continue;
      const amount = feeFor(db, h);
      const credit = Math.min(credits[h.id] ?? 0, amount);
      if (credit > 0) credits[h.id] = round2(credits[h.id] - credit);
      charges.push({
        id: `${h.id}-${p}`,
        houseId: h.id,
        kind: 'monthly',
        period: p,
        description: `Cuota ${periodLabel(p)}`,
        amount,
        dueDate: dueDateFor(p, db.config.dueDay),
        paid: credit,
      });
    }
  }

  if (charges.length === db.charges.length) return db;
  return { ...db, charges, credits };
}

/**
 * Registra un pago en efectivo y asigna el número de recibo. El dinero (pago + saldo a favor que ya tenía la casa)
 * cubre primero lo que debe, de lo más antiguo a lo más nuevo; después, meses completos adelantados;
 * lo que no completa una cuota queda como saldo a favor.
 */
export function applyPayment(
  db: DB,
  input: { houseId: string; amount: number; payerName: string; receivedBy: string; note: string; date: string },
): { db: DB; payment: Payment } {
  const creditUsed = round2(db.credits[input.houseId] ?? 0);
  let left = round2(input.amount + creditUsed);
  const updated = new Map<string, Charge>();
  const allocations: Payment['allocations'] = [];
  for (const c of openChargesOf(db, input.houseId)) {
    if (left <= 0) break;
    const take = Math.min(left, pendingOf(c));
    updated.set(c.id, { ...c, paid: round2(c.paid + take) });
    allocations.push({ chargeId: c.id, description: c.description, amount: round2(take) });
    left = round2(left - take);
  }

  // Meses adelantados: se crean ya pagados, con la cuota de hoy (si la cuota sube después, conservan este precio).
  const house = db.houses.find((h) => h.id === input.houseId);
  const fee = house ? feeFor(db, house) : 0;
  const created: Charge[] = [];
  if (fee > 0) {
    const taken = new Set(db.charges.filter((c) => c.houseId === input.houseId && c.kind === 'monthly').map((c) => c.period));
    const today = periodOf(input.date);
    let p = db.config.startPeriod > today ? db.config.startPeriod : today;
    while (left >= fee) {
      while (taken.has(p)) p = addMonths(p, 1);
      created.push({ id: `${input.houseId}-${p}`, houseId: input.houseId, kind: 'monthly', period: p, description: `Cuota ${periodLabel(p)}`, amount: fee, dueDate: dueDateFor(p, db.config.dueDay), paid: fee });
      allocations.push({ chargeId: `${input.houseId}-${p}`, description: `Cuota ${periodLabel(p)} (adelantada)`, amount: fee });
      taken.add(p);
      left = round2(left - fee);
    }
  }
  const payment: Payment = {
    id: `pay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    houseId: input.houseId,
    receiptNo: db.config.nextReceiptNo,
    date: input.date,
    amount: round2(input.amount),
    payerName: input.payerName,
    receivedBy: input.receivedBy,
    note: input.note,
    allocations,
    credit: left,
    creditUsed,
  };
  // El saldo a favor anterior ya entró en el cálculo: el que queda es el sobrante.
  const credits = { ...db.credits };
  if (left > 0) credits[input.houseId] = left;
  else delete credits[input.houseId];
  return {
    payment,
    db: {
      ...db,
      config: { ...db.config, nextReceiptNo: db.config.nextReceiptNo + 1 },
      charges: [...db.charges.map((c) => updated.get(c.id) ?? c), ...created],
      payments: [...db.payments, payment],
      credits,
    },
  };
}

/**
 * Deshace lo que aplicó un pago: devuelve a sus cuotas lo pagado y deja el saldo a favor como estaba antes.
 * Devuelve un mensaje si no se puede sin descuadrar cuentas. El pago sigue en la lista: quien llama decide.
 */
function undoPayment(db: DB, old: Payment, isLatest: boolean, action: string): DB | string {
  if (old.voidedAt) return 'Este recibo está anulado.';
  // Con saldo a favor de por medio, un pago posterior o una cuota nueva pudo haber usado ese dinero:
  // deshacerlo dejaría cuotas pagadas con dinero que ya no existe.
  const touchesCredit = old.credit > 0 || (old.creditUsed ?? 0) > 0;
  if (touchesCredit && (!isLatest || round2(db.credits[old.houseId] ?? 0) < old.credit)) {
    return `Este pago usó o dejó saldo a favor que ya se aplicó después (en otro pago o en una cuota nueva), así que no se puede ${action}.`;
  }
  const back = new Map<string, number>();
  for (const a of old.allocations) back.set(a.chargeId, round2((back.get(a.chargeId) ?? 0) + a.amount));
  const credits = { ...db.credits };
  credits[old.houseId] = round2((credits[old.houseId] ?? 0) - old.credit + (old.creditUsed ?? 0));
  if (credits[old.houseId] <= 0) delete credits[old.houseId];
  return {
    ...db,
    charges: db.charges.map((c) => (back.has(c.id) ? { ...c, paid: round2(c.paid - back.get(c.id)!) } : c)),
    credits,
  };
}

/** Meses que el pago creó como adelantados y que quedaron sin pagar: se quitan (no son deuda real). */
function dropUnpaidPrepaid(charges: Charge[], old: Payment): Charge[] {
  const prepaid = new Set(old.allocations.filter((a) => a.description.endsWith('(adelantada)')).map((a) => a.chargeId));
  return charges.filter((c) => !(prepaid.has(c.id) && c.paid === 0));
}

/**
 * Corrige un pago: deshace lo que aplicó (cuotas y saldo a favor) y lo vuelve a aplicar con los datos nuevos.
 * Conserva el id y el número de recibo. Devuelve un mensaje si no se puede corregir sin descuadrar cuentas.
 */
export function editPayment(
  db: DB,
  old: Payment,
  input: { amount: number; payerName: string; note: string; date: string; editedBy: string },
  isLatest: boolean, // ¿es el último pago vigente de la casa?
): { db: DB; payment: Payment } | string {
  const undone = undoPayment(db, old, isLatest, 'corregir. Registra la diferencia como un pago nuevo');
  if (typeof undone === 'string') return undone;
  const r = applyPayment(
    // Los meses adelantados se quitan antes de reaplicar: si quedaran en $0 se cobrarían como deuda y perderían
    // la marca "(adelantada)", y una anulación posterior ya no sabría quitarlos.
    // applyPayment toma el número de recibo de la configuración: se conserva el del recibo original.
    {
      ...undone,
      charges: dropUnpaidPrepaid(undone.charges, old),
      config: { ...db.config, nextReceiptNo: old.receiptNo },
      payments: db.payments.filter((p) => p.id !== old.id),
    },
    { ...input, houseId: old.houseId, receivedBy: old.receivedBy },
  );
  const payment: Payment = { ...r.payment, id: old.id, editedAt: new Date().toISOString(), editedBy: input.editedBy };
  return {
    payment,
    db: { ...r.db, config: db.config, payments: db.payments.map((p) => (p.id === old.id ? payment : p)) },
  };
}

/**
 * Anula un recibo: deshace lo que aplicó y lo deja en la lista marcado como anulado (con motivo, quién y cuándo),
 * así el número de recibo no queda como un hueco. Un recibo anulado ya no cuenta como ingreso.
 */
export function voidPayment(db: DB, old: Payment, input: { reason: string; voidedBy: string }, isLatest: boolean): { db: DB; payment: Payment } | string {
  if (!input.reason.trim()) return 'Escribe el motivo de la anulación.';
  const undone = undoPayment(db, old, isLatest, 'anular');
  if (typeof undone === 'string') return undone;
  const payment: Payment = { ...old, voidedAt: new Date().toISOString(), voidedBy: input.voidedBy, voidReason: input.reason.trim() };
  return {
    payment,
    db: { ...undone, charges: dropUnpaidPrepaid(undone.charges, old), payments: db.payments.map((p) => (p.id === old.id ? payment : p)) },
  };
}

/** Pagos que cuentan: los anulados quedan solo como registro. */
export const validPayments = (payments: Payment[]) => payments.filter((p) => !p.voidedAt);

/**
 * ¿Se puede corregir (newAmount) o quitar (null) un saldo anterior? Devuelve el motivo si no, o null.
 * Lo pagado con recibo no se toca: esos pagos tienen que seguir teniendo a qué estar aplicados.
 */
export function openingChangeError(c: Charge, newAmount: number | null): string | null {
  if (c.kind !== 'opening') return 'Solo se pueden corregir los saldos anteriores.';
  if (c.paidBeforeSystem) return newAmount === null ? null : 'Un mes pagado antes del sistema no se corrige; si no corresponde, quítalo.';
  if (newAmount === null) return c.paid > 0 ? `Este saldo ya tiene ${money(c.paid)} pagados con recibo. Corrige el monto en lugar de quitarlo.` : null;
  if (!(newAmount > 0)) return 'El monto debe ser mayor que cero. Para quitar el saldo usa "Quitar".';
  if (round2(newAmount) < c.paid) return `Ya se pagaron ${money(c.paid)} de este saldo: el monto no puede ser menor.`;
  return null;
}

// shortcut: herramienta temporal para dejar casas al día mientras se depuran los saldos; poner en false para quitar el botón.
export const ALLOW_SET_UP_TO_DATE = true;

/** "Poner al día": da por pagado lo pendiente de cada cuota, como ajuste de administración (sin recibo). Devuelve solo las cuotas que cambian. */
export function settleCharges(charges: Charge[], by: string, at: string): Charge[] {
  return charges
    .filter((c) => pendingOf(c) > 0)
    .map((c) => ({ ...c, paid: c.amount, adjustment: round2((c.adjustment ?? 0) + pendingOf(c)), adjustedAt: at, adjustedBy: by }));
}

export interface QueueItem {
  key: string;
  type: 'advance' | 'overdue';
  house: House;
  relation: Relation;
  person: Person;
  amount: number;
  months: string[];
  dueDate: string;
  sent: boolean;
}

/** Cola de avisos del día (lo que en producción arma la función diaria). */
export function notificationQueue(db: DB, today: string): QueueItem[] {
  const items: QueueItem[] = [];
  const sentKeys = new Set(db.notifications.map((n) => n.key));
  const current = periodOf(today);

  for (const h of db.houses) {
    const overdue = overdueChargesOf(db, h.id, today);
    const currentCharge = db.charges.find((c) => c.houseId === h.id && c.kind === 'monthly' && c.period === current);
    // Una casa en mora recibe solo el aviso de mora, no dos mensajes el mismo día.
    const advance =
      overdue.length === 0 &&
      currentCharge &&
      pendingOf(currentCharge) > 0 &&
      today <= currentCharge.dueDate &&
      today >= addDays(currentCharge.dueDate, -db.config.advanceDays);

    for (const { relation, person } of recipients(h, h.notifyTo)) {
      if (overdue.length) {
        const key = `overdue|${h.id}|${relation}|${today}`;
        items.push({
          key,
          type: 'overdue',
          house: h,
          relation,
          person,
          amount: round2(overdue.reduce((s, c) => s + pendingOf(c), 0)),
          months: overdue.map((c) => (c.kind === 'monthly' ? capitalize(periodLabel(c.period)) : c.description)),
          dueDate: overdue[0].dueDate,
          sent: sentKeys.has(key),
        });
      }
      if (advance && currentCharge) {
        const key = `advance|${h.id}|${relation}|${current}`;
        items.push({
          key,
          type: 'advance',
          house: h,
          relation,
          person,
          amount: pendingOf(currentCharge),
          months: [capitalize(periodLabel(current))],
          dueDate: currentCharge.dueDate,
          sent: sentKeys.has(key),
        });
      }
    }
  }
  return items;
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newVisitCode(db: DB): string {
  const used = new Set(db.visits.map((v) => v.code));
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!used.has(code)) return code;
  }
}
