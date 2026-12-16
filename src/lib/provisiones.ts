// ---------------------------------------------------------------------------
// Histórico de provisiones laborales por colaborador (aguinaldo, vacaciones,
// indemnización) y cálculo de la liquidación final al dar de baja.
//
// CÓMO SE ACUMULA:
// 1) Cada vez que se aprueba una planilla (PayrollPeriod con status
//    "APROBADA"), el Payslip de ese colaborador ya trae guardado cuánto se
//    provisionó en ese período (ver src/lib/payroll.ts). Eso se SUMA como
//    base del acumulado.
// 2) Además, se PRORRATEA por día el tramo entre el fin de la última planilla
//    aprobada (su `periodEnd`) y la fecha de corte solicitada (hoy, o la
//    fecha de baja) — así un colaborador que sale a mitad de un período no
//    pierde esos días sueltos. Si una planilla vieja no tiene `periodEnd`
//    guardado (periodos creados antes de este campo), se usa su `createdAt`
//    como aproximación de hasta dónde llegaba cubierto.
//
// PAGOS Y DISFRUTE: el aguinaldo pagado en diciembre y las vacaciones tomadas
// se registran como ProvisionMovement y se restan del acumulado para dar el
// "saldo" pendiente. La indemnización no tiene pagos parciales — solo se
// liquida una vez, al dar de baja.
// ---------------------------------------------------------------------------

import { prisma } from "@/lib/prisma";
import {
  calcularIR,
  calcularHorasExtra,
  provisionAguinaldoPorDias,
  provisionVacacionesPorDias,
  diasVacacionesPorDias,
  provisionIndemnizacionPorDias,
  RETENCION_SERVICIOS_PROFESIONALES,
  type TipoContratoKey,
} from "@/lib/payroll";
import { mesesEntre, diasEntre360 } from "@/lib/dateUtils";

export type TerminationTypeKey =
  | "RENUNCIA"
  | "DESPIDO_JUSTA_CAUSA"
  | "DESPIDO_SIN_CAUSA"
  | "OTRA_CAUSA_AJENA";

// Indemnización por antigüedad (Art. 45 CT) normalmente solo corresponde
// cuando la relación termina por causas ajenas al trabajador — no en
// renuncia voluntaria ni en despido con justa causa (Art. 48 CT).
// IMPORTANTE: esto es una guía general, no asesoría legal — un caso real
// (sobre todo uno disputado) debe revisarlo un abogado laboral nicaragüense.
export const TERMINATION_LABELS: Record<
  TerminationTypeKey,
  { label: string; aplicaIndemnizacion: boolean; ayuda: string }
> = {
  RENUNCIA: {
    label: "Renuncia voluntaria",
    aplicaIndemnizacion: false,
    ayuda: "El colaborador se va por su propia decisión. No genera indemnización por antigüedad.",
  },
  DESPIDO_JUSTA_CAUSA: {
    label: "Despido con justa causa (Art. 48 CT)",
    aplicaIndemnizacion: false,
    ayuda: "Falta grave comprobada del colaborador. No genera indemnización por antigüedad.",
  },
  DESPIDO_SIN_CAUSA: {
    label: "Despido sin causa justificada",
    aplicaIndemnizacion: true,
    ayuda: "El negocio termina la relación sin una causa legal comprobada. Sí genera indemnización por antigüedad.",
  },
  OTRA_CAUSA_AJENA: {
    label: "Otra causa ajena al trabajador (mutuo acuerdo, cierre del negocio, etc.)",
    aplicaIndemnizacion: true,
    ayuda: "Cualquier otro motivo no atribuible al colaborador. Sí genera indemnización por antigüedad.",
  },
};

export function aplicaIndemnizacionPorTipo(tipo: TerminationTypeKey): boolean {
  return TERMINATION_LABELS[tipo]?.aplicaIndemnizacion ?? false;
}

export interface BalanceProvisiones {
  // Salario bruto mensual actual del colaborador — se usa para valorar horas
  // extra pendientes al momento de la baja. 0 si el colaborador no existe.
  salarioActual: number;
  aguinaldoAcumulado: number;
  aguinaldoPagado: number;
  aguinaldoSaldo: number;
  vacacionesAcumulado: number;
  vacacionesTomado: number;
  vacacionesSaldo: number;
  // Lo mismo que vacacionesAcumulado/Tomado/Saldo, pero en DÍAS en vez de
  // córdobas — para saber cuántos días puede tomarse el colaborador, no solo
  // cuánto le corresponde en plata (ver diasVacacionesPorDias() en
  // src/lib/payroll.ts). vacacionesTomado ya viene del campo `dias` que
  // registrarVacacionesTomadas() guarda directo en el ProvisionMovement, no
  // de reconstruirlo a partir del monto pagado.
  vacacionesDiasAcumulado: number;
  vacacionesDiasTomado: number;
  vacacionesDiasSaldo: number;
  // Total acumulado a la fecha de corte — es lo que se pagaría por
  // indemnización SI la baja aplicara (ver aplicaIndemnizacionPorTipo).
  indemnizacionAcumulada: number;
  // Días sueltos (después de la última planilla aprobada) que se
  // prorratearon por día para llegar a la fecha de corte. 0 si la fecha de
  // corte ya estaba cubierta por una planilla aprobada, o si el colaborador
  // no tiene planillas ni fecha de ingreso registrada.
  diasProrrateados: number;
}

/**
 * Fecha de corte del CICLO DE AGUINALDO que corresponde pagar en diciembre
 * (Ley No. 117, Ley del Salario por Décimo Tercer Mes — Art. 1/3/4). El año
 * de aguinaldo va del 1 de diciembre al 30 de noviembre siguiente, y se paga
 * dentro de los primeros 10 días de diciembre; NUNCA es el año calendario ni
 * depende de la fecha de ingreso de cada colaborador.
 *
 * Esto es DISTINTO del corte "hasta hoy" que usa `balanceProvisiones()` por
 * defecto (pensado para saber cuánto lleva acumulado un colaborador en
 * cualquier momento, por ejemplo al liquidarlo) — aquí, al generar el pago
 * de diciembre, los días que ya corrieron de ESTE diciembre (si lo generas
 * el día 5, el 10, etc.) NO deben entrar en el aguinaldo que se paga ESTE
 * diciembre: esos días ya pertenecen al ciclo que cierra el 30 de noviembre
 * del año SIGUIENTE, y se le pagarán en la próxima planilla de aguinaldo.
 * Si no se recortara así, un colaborador recién contratado (pocos días de
 * antigüedad) sale más afectado: esos días de diciembre de más pesan mucho
 * más como porcentaje de su aguinaldo todavía pequeño.
 *
 * Nunca se proyecta hacia el futuro: si hoy mismo es antes del 30 de
 * noviembre de este ciclo, el corte es hoy (no tiene sentido "adelantar"
 * días que el colaborador todavía no ha trabajado).
 */
export function corteCicloAguinaldo(hoy: Date = new Date()): Date {
  const anioCiclo = hoy.getMonth() === 0 ? hoy.getFullYear() - 1 : hoy.getFullYear();
  const finDeCiclo = new Date(anioCiclo, 10, 30); // 30 de noviembre (mes 10 = noviembre, 0-indexado)
  return finDeCiclo < hoy ? finDeCiclo : hoy;
}

/**
 * Acumulado de provisiones de un colaborador hasta la fecha `hasta`
 * (por defecto, hoy). Para un colaborador dado de baja, pásale su fecha de
 * baja para "congelar" el cálculo ahí en vez de seguir corriendo hasta hoy.
 * Para generar el PAGO de aguinaldo de diciembre específicamente, pásale
 * `corteCicloAguinaldo()` en vez del default — ver su comentario arriba.
 */
export async function balanceProvisiones(employeeId: string, hasta: Date = new Date()): Promise<BalanceProvisiones> {
  const [employee, payslips, movimientos] = await Promise.all([
    prisma.employee.findUnique({ where: { id: employeeId } }),
    prisma.payslip.findMany({
      where: { employeeId, period: { status: "APROBADA" } },
      select: {
        provisionAguinaldo: true,
        provisionVacaciones: true,
        provisionIndemnizacion: true,
        createdAt: true,
        period: { select: { periodEnd: true } },
      },
    }),
    prisma.provisionMovement.findMany({ where: { employeeId } }),
  ]);

  const aguinaldoDePlanillas = round2(payslips.reduce((a, p) => a + Number(p.provisionAguinaldo), 0));
  const vacacionesDePlanillas = round2(payslips.reduce((a, p) => a + Number(p.provisionVacaciones), 0));
  const indemnizacionDePlanillas = round2(payslips.reduce((a, p) => a + Number(p.provisionIndemnizacion), 0));

  // Prorrateo del tramo final: desde el día siguiente al fin de la última
  // planilla aprobada (o desde su fecha de ingreso, si nunca se le ha
  // corrido una) hasta la fecha de corte — para no perder los días sueltos
  // de un colaborador que sale a mitad de un período.
  let diasProrrateados = 0;
  let aguinaldoProrrateo = 0;
  let vacacionesProrrateo = 0;
  let indemnizacionProrrateo = 0;

  // Employee.acumulaPrestaciones decide, sin importar el tipo de contrato
  // (ver nota en calcularPeriodo(), src/lib/payroll.ts) — si está apagado no
  // se prorratea nada del tramo final.
  const acumula = employee ? employee.acumulaPrestaciones : false;

  if (employee && acumula) {
    const fechasCobertura = payslips.map((p) => p.period.periodEnd ?? p.createdAt);
    const ultimaFechaCubierta =
      fechasCobertura.length > 0 ? new Date(Math.max(...fechasCobertura.map((d) => d.getTime()))) : null;

    const desde = ultimaFechaCubierta
      ? new Date(ultimaFechaCubierta.getTime() + 24 * 60 * 60 * 1000)
      : new Date(employee.startDate);

    if (desde <= hasta) {
      const dias = diasEntre360(desde, hasta) + 1;
      if (dias > 0) {
        const salario = Number(employee.grossSalary);
        const mesesAlIniciarTramo = mesesEntre(new Date(employee.startDate), desde);
        diasProrrateados = dias;
        aguinaldoProrrateo = provisionAguinaldoPorDias(salario, dias);
        vacacionesProrrateo = provisionVacacionesPorDias(salario, dias);
        indemnizacionProrrateo = provisionIndemnizacionPorDias(salario, mesesAlIniciarTramo, dias);
      }
    }
  }

  const aguinaldoAcumulado = round2(aguinaldoDePlanillas + aguinaldoProrrateo);
  const vacacionesAcumulado = round2(vacacionesDePlanillas + vacacionesProrrateo);
  const indemnizacionAcumulada = round2(indemnizacionDePlanillas + indemnizacionProrrateo);

  // vacacionesDiasAcumulado: a diferencia del monto en córdobas de arriba
  // (que sí depende de sumar lo que cada planilla aprobada provisionó, porque
  // el salario de referencia pudo cambiar entre una y otra), los DÍAS de
  // vacaciones acumulados son, por ley, un concepto puramente de TIEMPO
  // trabajado (Art. 76-82 CT: 2.5 días por cada mes completo trabajado desde
  // el ingreso). No dependen de cuántas planillas se hayan corrido, de qué
  // periodicidad se haya seleccionado en cada una, ni de si una planilla
  // cubrió medio mes o un mes completo — eso solo afecta CÓMO se reparte el
  // pago, no cuánto tiempo lleva trabajando la persona. Por eso se calculan
  // directo desde la fecha de ingreso hasta la fecha de corte, con la misma
  // convención de 30 días por mes que usa el resto de la plataforma.
  //
  // Antes esto se sumaba planilla por planilla (reconstruyendo con la
  // periodicidad de cada una los comprobantes viejos que no tenían
  // `diasVacaciones` guardado) más un prorrateo del tramo final — pero esa
  // suma se puede inflar cuando a un colaborador se le corrieron planillas
  // parciales (de arranque, por ejemplo) con una periodicidad que no
  // correspondía a lo que esa planilla realmente cubría en el calendario
  // (ej. una quincena corrida como "Mensual"): cada una de esas planillas
  // sumaba un mes completo de días aunque el tiempo real transcurrido fuera
  // menor, duplicando días entre planillas consecutivas. Calcularlo directo
  // desde el ingreso evita por completo ese problema, sin importar cuántas
  // planillas parciales se hayan corrido ni cómo se hayan etiquetado.
  const diasDesdeIngreso = employee ? diasEntre360(new Date(employee.startDate), hasta) + 1 : 0;
  const vacacionesDiasAcumulado =
    employee && acumula && diasDesdeIngreso > 0 ? diasVacacionesPorDias(diasDesdeIngreso) : 0;

  const aguinaldoPagado = round2(
    movimientos.filter((m) => m.tipo === "AGUINALDO").reduce((a, m) => a + Number(m.amount), 0)
  );
  const vacacionesTomado = round2(
    movimientos.filter((m) => m.tipo === "VACACIONES").reduce((a, m) => a + Number(m.amount), 0)
  );
  // El campo `dias` ya se guarda directo en cada ProvisionMovement de
  // vacaciones (ver registrarVacacionesTomadas() en actions.ts) — se suma
  // tal cual, sin reconstruirlo a partir del monto pagado.
  const vacacionesDiasTomado = round2(
    movimientos.filter((m) => m.tipo === "VACACIONES").reduce((a, m) => a + Number(m.dias ?? 0), 0)
  );

  return {
    salarioActual: employee ? Number(employee.grossSalary) : 0,
    aguinaldoAcumulado,
    aguinaldoPagado,
    aguinaldoSaldo: round2(Math.max(0, aguinaldoAcumulado - aguinaldoPagado)),
    vacacionesAcumulado,
    vacacionesTomado,
    vacacionesSaldo: round2(Math.max(0, vacacionesAcumulado - vacacionesTomado)),
    vacacionesDiasAcumulado,
    vacacionesDiasTomado,
    vacacionesDiasSaldo: round2(Math.max(0, vacacionesDiasAcumulado - vacacionesDiasTomado)),
    indemnizacionAcumulada,
    diasProrrateados,
  };
}

export interface DesgloseRetencion {
  bruto: number;
  inss: number;
  ir: number;
  neto: number;
}

/**
 * Retenciones sobre un monto gravable que se paga como si fuera, él solo, el
 * salario de un período — INSS laboral 7%, base imponible, expectativa de
 * renta anual (base × 12) y tarifa progresiva del Art. 23 (Ley 822) sobre esa
 * expectativa. Es EXACTAMENTE la misma fórmula que calcularIR() usa para la
 * planilla normal.
 *
 * NO se combina con el salario regular del colaborador ni con lo que ya haya
 * ganado en el año: el monto se evalúa de forma independiente contra la
 * tabla, igual que se evaluaría un cheque aparte. Por eso montos pequeños
 * casi siempre caen enteros en el tramo exento (hasta C$100,000 de
 * expectativa anual) y no generan IR, mientras que un monto grande se grava
 * igual que un mes normal de ese mismo salario.
 *
 * SIMPLIFICACIÓN: si el colaborador ya tuvo otros ingresos variables altos
 * en planillas anteriores de este mismo año, el método acumulativo del
 * Reglamento pediría sumarlos todos antes de aplicar la tabla — esta
 * plataforma no lleva ese acumulado interanual. Un contador debe confirmar
 * el cálculo antes de liquidar un caso real.
 */
/**
 * `tipoCambio`: igual que en calcularIR() — solo para un colaborador en
 * USD (Employee.moneda), para ubicar el tramo de la Tabla de IR (en
 * córdobas) antes de convertir el impuesto de vuelta a dólares. Ver el
 * comentario de calcularIR() en src/lib/payroll.ts.
 */
export function calcularRetencionIndependiente(
  bruto: number,
  exentoIR: boolean = false,
  tipoContrato: TipoContratoKey = "LABORAL",
  tipoCambio?: number
): DesgloseRetencion {
  if (bruto <= 0) {
    return { bruto: 0, inss: 0, ir: 0, neto: 0 };
  }
  if (tipoContrato === "SERVICIOS_PROFESIONALES") {
    // Mismo criterio que calcularPeriodo(): sin INSS, retención fija del
    // 10% en vez de la tabla progresiva (ver RETENCION_SERVICIOS_PROFESIONALES).
    // Al ser un porcentaje fijo, no depende de convertir nada a córdobas.
    // exentoIR (Cuota Fija) también exonera esto — ver el comentario en
    // calcularPeriodo() sobre por qué un negocio en Cuota Fija no actúa como
    // agente retenedor de servicios profesionales.
    const ir = exentoIR ? 0 : round2(bruto * RETENCION_SERVICIOS_PROFESIONALES);
    return { bruto: round2(bruto), inss: 0, ir, neto: round2(bruto - ir) };
  }
  const d = calcularIR(bruto, exentoIR, tipoCambio);
  return { bruto: round2(bruto), inss: d.inssLaboral, ir: d.irMensual, neto: d.neto };
}

export interface PagoPendienteItem {
  concepto: string;
  monto: number;
}

export interface DesgloseLiquidacion extends BalanceProvisiones {
  aplicaIndemnizacion: boolean;
  indemnizacion: number;
  // Horas extra pendientes de pagar al momento de la baja (Art. 62/65 CT,
  // recargo del 100%) — valoradas con el salario actual del colaborador. El
  // monto también forma parte de gravable.bruto, más abajo.
  horasExtraCantidad: number;
  horasExtraMonto: number;
  // Cada concepto de pago pendiente por separado, para mostrarlo desglosado
  // (el monto de cada uno también forma parte de gravable.bruto, más abajo).
  pagosPendientes: PagoPendienteItem[];
  // Vacaciones pendientes (balance.vacacionesSaldo) + horas extra pendientes
  // + todos los pagos pendientes, sumados en UNA sola base gravable — así se
  // paga en la práctica un solo cheque de liquidación, y así lo calculan
  // también los formatos reales de liquidación (ej. el de Grupo STT): el
  // aguinaldo y la indemnización quedan FUERA de esta base porque están
  // exentos de ley (Art. 97 y Art. 45 CT); vacaciones, horas extra y pagos
  // pendientes sí son gravables, se suman, y el INSS laboral (7%) y el IR se
  // calculan UNA sola vez sobre ese total combinado — no por separado.
  gravable: DesgloseRetencion;
  // Suma de TODOS los ingresos de la liquidación (exentos + gravables),
  // antes de cualquier retención — útil para mostrar un renglón de "Total
  // ingresos" igual que en un comprobante de liquidación tradicional.
  totalIngresos: number;
  total: number;
}

/**
 * Calcula lo que corresponde pagarle a un colaborador si se le diera de baja
 * en `terminatedAt` con el tipo de terminación indicado, incluyendo
 * cualquier pago pendiente (quincena no planillada, mes adicional, comisión,
 * etc. — pueden ser varios conceptos a la vez) con sus retenciones de ley.
 * Las provisiones se calculan CONGELADAS a esa fecha (no a hoy),
 * prorrateando por día el tramo desde la última planilla aprobada. No
 * escribe nada en la base de datos — eso lo hace la acción darDeBaja al
 * confirmar.
 *
 * Vacaciones pendientes y los pagos pendientes se pagan juntos en el mismo
 * cheque de liquidación, así que se SUMAN en una sola base gravable y la
 * retención de Ley 822 se calcula UNA sola vez sobre ese total combinado (no
 * una vez por concepto) — así es como de verdad se paga en la práctica, y
 * así lo hacen los formatos reales de liquidación.
 */
export async function calcularLiquidacion(
  employeeId: string,
  terminationType: TerminationTypeKey,
  terminatedAt: Date,
  pagosPendientes: PagoPendienteItem[] = [],
  horasExtraCantidad: number = 0,
  exentoIR: boolean = false,
  tipoContrato: TipoContratoKey = "LABORAL",
  // Tipo de cambio (córdobas por 1 dólar) — solo necesario si el colaborador
  // está en USD (Employee.moneda); ver calcularRetencionIndependiente() y el
  // comentario de calcularIR() en src/lib/payroll.ts.
  tipoCambio?: number
): Promise<DesgloseLiquidacion> {
  const balance = await balanceProvisiones(employeeId, terminatedAt);
  // La elegibilidad depende del motivo de la baja — ver aplicaIndemnizacionPorTipo().
  // Si el colaborador no acumula prestaciones (normal para servicios
  // profesionales, salvo que el negocio lo haya activado a mano — ver
  // Employee.acumulaPrestaciones), balance.indemnizacionAcumulada ya viene
  // en cero desde balanceProvisiones(), así que no hace falta repetir aquí
  // ningún chequeo de tipo de contrato.
  const aplicaIndemnizacion = aplicaIndemnizacionPorTipo(terminationType);
  const indemnizacion = aplicaIndemnizacion ? balance.indemnizacionAcumulada : 0;

  const horasExtraMonto = round2(calcularHorasExtra(balance.salarioActual, Math.max(horasExtraCantidad, 0)));

  const pagoPendienteBrutoTotal = round2(
    pagosPendientes.reduce((a, p) => a + Math.max(p.monto, 0), 0)
  );
  const gravableBruto = round2(balance.vacacionesSaldo + horasExtraMonto + pagoPendienteBrutoTotal);
  const gravable = calcularRetencionIndependiente(gravableBruto, exentoIR, tipoContrato, tipoCambio);

  const totalIngresos = round2(balance.aguinaldoSaldo + gravableBruto + indemnizacion);
  const total = round2(balance.aguinaldoSaldo + indemnizacion + gravable.neto);

  return {
    ...balance,
    aplicaIndemnizacion,
    indemnizacion,
    horasExtraCantidad: Math.max(horasExtraCantidad, 0),
    horasExtraMonto,
    pagosPendientes,
    gravable,
    totalIngresos,
    total,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
