"use server";

import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { calcularPeriodo, normalizarPeriodicidad, type PeriodicidadKey } from "@/lib/payroll";
import { esExentoIR } from "@/lib/regimenFiscal";
import { parsearExcelColaboradores } from "@/lib/bulkImport";
import {
  calcularLiquidacion,
  TERMINATION_LABELS,
  type TerminationTypeKey,
  type PagoPendienteItem,
} from "@/lib/provisiones";
import { generarPDFPreplanilla, generarPDFListadoPago } from "@/lib/pdfPreplanilla";
import { enviarPDFPorCorreo } from "@/lib/email";
import { redirect } from "next/navigation";
import crypto from "crypto";

import { mesesEntre } from "@/lib/dateUtils";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Valida un valor de periodicidad suelto (de un campo de formulario) — ver
// normalizarPeriodicidad() en src/lib/payroll.ts (única fuente de verdad,
// compartida con las páginas de Colaboradores/Nómina/Históricos).
const validarPeriodicidad = normalizarPeriodicidad;

/**
 * Lee la periodicidad HABITUAL de un colaborador a anular para ESTA corrida
 * nada más — el formulario a mano manda un select `periodicidad_<id>` por
 * cada fila (ver src/app/dashboard/nomina/page.tsx), ya pre-marcado con la
 * periodicidad que el colaborador tiene guardada (Employee.periodicidad).
 * Si por lo que sea no viene nada en el formulario (ej. una carga por
 * Excel, que no tiene esta fila), cae de vuelta a `fallback` — normalmente
 * la periodicidad guardada de ese mismo colaborador.
 */
function leerPeriodicidadPorEmpleado(formData: FormData, employeeId: string, fallback: PeriodicidadKey): PeriodicidadKey {
  const raw = formData.get(`periodicidad_${employeeId}`);
  return raw === null ? fallback : validarPeriodicidad(raw);
}

/** Resume la periodicidad de un conjunto de comprobantes para mostrar en Históricos — la común si todos comparten una, o "MIXTA" si se mezclaron distintas en la misma corrida. */
function resumirPeriodicidad(periodicidades: PeriodicidadKey[]): string {
  const distintas = new Set(periodicidades);
  if (distintas.size === 0) return "MENSUAL";
  if (distintas.size === 1) return periodicidades[0];
  return "MIXTA";
}

/**
 * Lee el tipo de cambio (córdobas por 1 dólar) del formulario de "Correr
 * nómina" — undefined si viene vacío o inválido. Solo importa cuando la
 * corrida incluye al menos un colaborador en USD (ver Employee.moneda);
 * para una corrida 100% en córdobas se ignora por completo.
 */
function leerTipoCambio(formData: FormData): number | undefined {
  const n = Number(formData.get("tipoCambio") || 0);
  return n > 0 ? n : undefined;
}

async function requireCompanyId(): Promise<string> {
  const session = await getServerSession(authOptions);
  const companyId = (session?.user as any)?.companyId;
  if (!companyId) redirect("/login");
  return companyId as string;
}

// Enlace público de aprobación por correo/WhatsApp/lo que sea — ver el
// comentario grande en schema.prisma. Se usa tanto al enviar la preplanilla
// por correo (enviarPlanillaPorCorreo) como al generar el enlace para
// compartir a mano (generarEnlaceAprobacion). El token se genera una sola
// vez por período y se reutiliza siempre — así cualquier copia del enlace
// que ya hayas compartido sigue sirviendo.
async function obtenerOCrearEnlaceAprobacion(
  periodId: string,
  existingToken: string | null,
  destinatarioEmail?: string
): Promise<string> {
  const token = existingToken || crypto.randomBytes(24).toString("base64url");
  await prisma.payrollPeriod.update({
    where: { id: periodId },
    data: {
      clientApprovalToken: token,
      ...(destinatarioEmail ? { clientApprovalEmail: destinatarioEmail } : {}),
    },
  });
  const base = (process.env.NEXTAUTH_URL || "").replace(/\/+$/, "");
  return `${base}/aprobar/${token}`;
}

export async function addEmployee(formData: FormData) {
  const companyId = await requireCompanyId();
  const fullName = String(formData.get("fullName") || "").trim();
  const cedula = String(formData.get("cedula") || "").trim();
  const cuentaBancaria = String(formData.get("cuentaBancaria") || "").trim();
  const role = String(formData.get("role") || "").trim();
  const grossSalary = Number(formData.get("grossSalary") || 0);
  const startDateRaw = String(formData.get("startDate") || "");
  const startDate = startDateRaw ? new Date(startDateRaw) : new Date();
  const tipoContratoRaw = String(formData.get("tipoContrato") || "LABORAL");
  const tipoContrato = tipoContratoRaw === "SERVICIOS_PROFESIONALES" ? "SERVICIOS_PROFESIONALES" : "LABORAL";
  // La casilla decide, sin importar el tipo de contrato — normalmente se
  // deja sin marcar para servicios profesionales (no es un derecho de esa
  // relación civil/mercantil), pero el negocio puede activarla a mano si en
  // la práctica sí le reconoce prestaciones a ese colaborador.
  const acumulaPrestaciones = formData.get("acumulaPrestaciones") !== null;
  // NIO (córdobas) por defecto, o USD si se marca que el colaborador se paga
  // en dólares — ver comentario de Employee.moneda en schema.prisma. El
  // salario de arriba queda guardado en ESA moneda.
  const moneda = String(formData.get("moneda") || "NIO") === "USD" ? "USD" : "NIO";
  // MENSUAL por defecto, o la periodicidad habitual que se le indique (ver
  // Employee.periodicidad en schema.prisma) — con qué frecuencia se le paga
  // normalmente a este colaborador, sin importar lo que use el resto del
  // negocio.
  const periodicidad = validarPeriodicidad(formData.get("periodicidad"));
  if (!fullName || !role || grossSalary <= 0) return;
  await prisma.employee.create({
    data: {
      companyId,
      fullName,
      cedula: cedula || null,
      cuentaBancaria: cuentaBancaria || null,
      role,
      grossSalary,
      startDate,
      tipoContrato,
      acumulaPrestaciones,
      moneda,
      periodicidad,
    },
  });
  redirect("/dashboard/colaboradores?ok=1");
}

/**
 * Cambia la moneda y/o la periodicidad habitual de un colaborador ya
 * existente — ver Employee.moneda y Employee.periodicidad en
 * schema.prisma. No recalcula planillas ya aprobadas (quedan como
 * constancia fija de lo que se calculó en su momento, cada una con su
 * propia Payslip.moneda/Payslip.periodicidad) — solo decide cómo se
 * calculan las PRÓXIMAS corridas de este colaborador.
 */
export async function actualizarMoneda(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee) return;

  const moneda = String(formData.get("moneda") || "NIO") === "USD" ? "USD" : "NIO";
  const periodicidad = validarPeriodicidad(formData.get("periodicidad"));
  await prisma.employee.update({ where: { id: employeeId }, data: { moneda, periodicidad } });
  redirect(`/dashboard/colaboradores/${employeeId}?ok=moneda`);
}

/**
 * Corrige la fecha de ingreso de un colaborador ya existente — por ejemplo,
 * cuando se agregó al sistema días después de su primer día real de trabajo
 * y quedó con la fecha en que se dio de alta en Ceiba en vez de su fecha de
 * ingreso real. Esto alimenta la antigüedad (tasa de indemnización por año,
 * Art. 45 CT) y, para un colaborador sin planillas aprobadas todavía, el
 * prorrateo de provisiones desde su ingreso — así que vale la pena
 * corregirla apenas se note el error, aunque no recalcula planillas ya
 * aprobadas (esas quedan tal como se calcularon en su momento).
 */
export async function actualizarFechaIngreso(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee) return;

  const startDateRaw = String(formData.get("startDate") || "");
  if (!startDateRaw) return;
  const startDate = new Date(startDateRaw);
  if (Number.isNaN(startDate.getTime())) return;

  await prisma.employee.update({ where: { id: employeeId }, data: { startDate } });
  redirect(`/dashboard/colaboradores/${employeeId}?ok=ingreso`);
}

/**
 * Cambia el tipo de contrato y/o si acumula prestaciones de un colaborador
 * ya existente — desde su página de detalle. No toca nada más (salario,
 * nombre, etc. se editan con la carga de Excel o directo en la base).
 */
export async function actualizarTipoContrato(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee) return;

  const tipoContratoRaw = String(formData.get("tipoContrato") || "LABORAL");
  const tipoContrato = tipoContratoRaw === "SERVICIOS_PROFESIONALES" ? "SERVICIOS_PROFESIONALES" : "LABORAL";
  // Independiente del tipo de contrato — ver nota en addEmployee arriba.
  const acumulaPrestaciones = formData.get("acumulaPrestaciones") !== null;

  await prisma.employee.update({
    where: { id: employeeId },
    data: { tipoContrato, acumulaPrestaciones },
  });
  redirect(`/dashboard/colaboradores/${employeeId}?ok=config`);
}

/**
 * Antes de crear un período de planilla, revisa si ya existe un BORRADOR con
 * el mismo nombre para este negocio — así se evita el caso de "le di clic
 * varias veces sin darme cuenta" que generaba períodos duplicados.
 */
async function existeBorradorConEseNombre(companyId: string, label: string) {
  const existente = await prisma.payrollPeriod.findFirst({
    where: { companyId, label: { equals: label, mode: "insensitive" }, status: "BORRADOR" },
  });
  return existente;
}

/**
 * Lee y valida las fechas de inicio/fin de un período desde el formulario.
 * Se guardan en el PayrollPeriod para que el histórico de provisiones sepa
 * exactamente hasta qué día quedó cubierto (ver src/lib/provisiones.ts) —
 * sin esto, un colaborador que sale a mitad de un período pierde esos días.
 */
function leerFechasPeriodo(formData: FormData, redirectA: string): { periodStart: Date; periodEnd: Date } {
  const periodStartRaw = String(formData.get("periodStart") || "");
  const periodEndRaw = String(formData.get("periodEnd") || "");
  if (!periodStartRaw || !periodEndRaw) {
    redirect(`${redirectA}?error=${encodeURIComponent("Indica la fecha de inicio y fin del período.")}`);
  }
  const periodStart = new Date(periodStartRaw);
  const periodEnd = new Date(periodEndRaw);
  if (periodEnd < periodStart) {
    redirect(`${redirectA}?error=${encodeURIComponent("La fecha de fin no puede ser anterior a la de inicio.")}`);
  }
  return { periodStart, periodEnd };
}

export async function runPayroll(formData: FormData) {
  const companyId = await requireCompanyId();

  const todosActivos = await prisma.employee.findMany({ where: { companyId, active: true } });
  if (todosActivos.length === 0) return;

  // "Incluir en esta corrida" — cada fila de la tabla trae una casilla
  // incluir_<id> marcada por defecto. Así se puede correr una planilla
  // SEPARADA solo para algunos colaboradores (ej. uno que se paga semanal,
  // aparte de la corrida mensual/quincenal de los demás) sin tocar a nadie
  // más — o dejarlos todos marcados, como siempre, para correrla junta.
  const employees = todosActivos.filter((e) => formData.get(`incluir_${e.id}`) !== null);
  if (employees.length === 0) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent("No marcaste a ningún colaborador para incluir en esta corrida.")}`
    );
  }

  const company = await prisma.company.findUnique({ where: { id: companyId } });
  const exentoIR = esExentoIR(company?.regimenFiscal);

  const label = String(formData.get("label") || "Período sin nombre").trim();
  const { periodStart, periodEnd } = leerFechasPeriodo(formData, "/dashboard/nomina");
  const tipoCambio = leerTipoCambio(formData);

  // Si algún colaborador incluido se paga en dólares, el tipo de cambio es
  // obligatorio — sin él no se puede calcular bien su IR (ver calcularIR()
  // en src/lib/payroll.ts).
  const faltaTipoCambio = employees.some((e) => e.moneda === "USD") && !tipoCambio;
  if (faltaTipoCambio) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(
        "Incluiste a un colaborador que se paga en dólares — indica el tipo de cambio (C$ por US$) de esta corrida."
      )}`
    );
  }

  const duplicado = await existeBorradorConEseNombre(companyId, label);
  if (duplicado) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(
        `Ya existe un borrador llamado "${label}" pendiente de aprobación. Ábrelo en Históricos, elimínalo o usa otro nombre de período.`
      )}`
    );
  }

  const hoy = new Date();

  // Cada colaborador se calcula con SU PROPIA periodicidad (ver comentario
  // de Employee.periodicidad en schema.prisma) — el select `periodicidad_
  // <id>` de esa fila, ya pre-marcado con lo que tiene guardado, la anula
  // solo para esta corrida si hace falta. Así se puede incluir en una
  // MISMA corrida a colaboradores con distinta periodicidad habitual (ej.
  // uno semanal junto a varios quincenales) sin tener que separarlos en
  // corridas distintas.
  const calculados = employees.map((e) => {
    const horasExtraCantidad = Number(formData.get(`horas_${e.id}`) || 0);
    const comisiones = Number(formData.get(`com_${e.id}`) || 0);
    const retroactivos = Number(formData.get(`retro_${e.id}`) || 0);
    const viaticos = Number(formData.get(`via_${e.id}`) || 0);
    const otrasDeducciones = Math.max(Number(formData.get(`otrasDed_${e.id}`)) || 0, 0);
    const otrasDeduccionesConcepto = String(formData.get(`otrasDedMotivo_${e.id}`) || "").trim() || null;
    const vacacionesDisfrutadasDias = Math.max(Number(formData.get(`vacTomadas_${e.id}`)) || 0, 0);
    const antiguedadMeses = mesesEntre(new Date(e.startDate), hoy);
    const monedaEmpleado = e.moneda === "USD" ? "USD" : "NIO";
    const periodicidadEmpleado = leerPeriodicidadPorEmpleado(formData, e.id, validarPeriodicidad(e.periodicidad));

    const d = calcularPeriodo({
      bruto: Number(e.grossSalary),
      horasExtraCantidad,
      comisiones,
      retroactivos,
      viaticos,
      antiguedadMeses,
      otrasDeducciones,
      otrasDeduccionesConcepto,
      exentoIR,
      tipoContrato: e.tipoContrato,
      acumulaPrestaciones: e.acumulaPrestaciones,
      periodicidad: periodicidadEmpleado,
      moneda: monedaEmpleado,
      tipoCambio,
      vacacionesDisfrutadasDias,
    });

    return { e, d, periodicidadEmpleado };
  });

  const periodicidadResumen = resumirPeriodicidad(calculados.map((c) => c.periodicidadEmpleado));
  const period = await prisma.payrollPeriod.create({
    data: { companyId, label, periodStart, periodEnd, periodicidad: periodicidadResumen },
  });

  await prisma.payslip.createMany({
    data: calculados.map(({ e, d, periodicidadEmpleado }) => ({
      periodId: period.id,
      employeeId: e.id,
      grossSalary: d.bruto,
      horasExtraCantidad: d.horasExtraCantidad,
      horasExtraMonto: d.horasExtraMonto,
      comisiones: d.comisiones,
      retroactivos: d.retroactivos,
      viaticos: d.viaticos,
      provisionAguinaldo: d.provisionAguinaldo,
      provisionVacaciones: d.provisionVacaciones,
      diasVacaciones: d.diasVacaciones,
      provisionIndemnizacion: d.provisionIndemnizacion,
      vacacionesDisfrutadasDias: d.vacacionesDisfrutadasDias,
      vacacionesDisfrutadasMonto: d.vacacionesDisfrutadasMonto,
      otrasDeducciones: d.otrasDeducciones,
      otrasDeduccionesConcepto: d.otrasDeduccionesConcepto,
      inssLaboral: d.inssLaboral,
      irMensual: d.irMensual,
      netPay: d.netoPagar,
      moneda: d.moneda,
      tipoCambioAplicado: d.tipoCambioAplicado ?? null,
      periodicidad: periodicidadEmpleado,
    })),
  });

  redirect(`/dashboard/historicos?periodo=${period.id}`);
}

export async function cargarPlanillaDesdeExcel(formData: FormData) {
  const companyId = await requireCompanyId();
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  const exentoIR = esExentoIR(company?.regimenFiscal);

  const file = formData.get("file") as File | null;
  const label = String(formData.get("label") || "Período sin nombre").trim();
  if (!file || file.size === 0) {
    redirect(`/dashboard/nomina?error=${encodeURIComponent("No seleccionaste ningún archivo.")}`);
  }
  const { periodStart, periodEnd } = leerFechasPeriodo(formData, "/dashboard/nomina");
  const tipoCambio = leerTipoCambio(formData);

  const duplicado = await existeBorradorConEseNombre(companyId, label);
  if (duplicado) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(
        `Ya existe un borrador llamado "${label}" pendiente de aprobación. Ábrelo en Históricos, elimínalo o usa otro nombre de período.`
      )}`
    );
  }

  const buffer = await file!.arrayBuffer();
  const { filas, errores } = parsearExcelColaboradores(buffer);

  if (filas.length === 0) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(errores[0] || "El archivo no tiene filas válidas.")}`
    );
  }

  const hoy = new Date();

  for (const f of filas) {
    let empleado: {
      id: string;
      startDate: Date;
      tipoContrato: "LABORAL" | "SERVICIOS_PROFESIONALES";
      acumulaPrestaciones: boolean;
      moneda: string;
      periodicidad: string;
    } | null = null;

    if (f.externalCode) {
      empleado = await prisma.employee.findUnique({
        where: { companyId_externalCode: { companyId, externalCode: f.externalCode } },
        select: { id: true, startDate: true, tipoContrato: true, acumulaPrestaciones: true, moneda: true, periodicidad: true },
      });
    }
    if (!empleado) {
      empleado = await prisma.employee.findFirst({
        where: { companyId, fullName: { equals: f.fullName, mode: "insensitive" } },
        select: { id: true, startDate: true, tipoContrato: true, acumulaPrestaciones: true, moneda: true, periodicidad: true },
      });
    }

    if (empleado) {
      await prisma.employee.update({
        where: { id: empleado.id },
        data: {
          fullName: f.fullName,
          role: f.role,
          grossSalary: f.grossSalary,
          externalCode: f.externalCode ?? undefined,
          ...(f.cedula ? { cedula: f.cedula } : {}),
          ...(f.cuentaBancaria ? { cuentaBancaria: f.cuentaBancaria } : {}),
          ...(f.startDate ? { startDate: f.startDate } : {}),
        },
      });
    } else {
      const nuevo = await prisma.employee.create({
        data: {
          companyId,
          externalCode: f.externalCode,
          fullName: f.fullName,
          cedula: f.cedula ?? null,
          cuentaBancaria: f.cuentaBancaria ?? null,
          role: f.role,
          grossSalary: f.grossSalary,
          startDate: f.startDate ?? hoy,
        },
      });
      empleado = {
        id: nuevo.id,
        startDate: nuevo.startDate,
        tipoContrato: nuevo.tipoContrato,
        acumulaPrestaciones: nuevo.acumulaPrestaciones,
        moneda: nuevo.moneda,
        periodicidad: nuevo.periodicidad,
      };
    }

    (f as any)._employeeId = empleado.id;
    (f as any)._startDate = empleado.startDate;
    // La plantilla de Excel no trae tipo de contrato, moneda ni
    // periodicidad — se respeta lo que el colaborador ya tenía configurado
    // (o LABORAL/NIO/MENSUAL por defecto si es nuevo; para un colaborador
    // en dólares o con otra periodicidad habitual, configúralo primero en
    // Colaboradores y luego súbelo por Excel como siempre).
    (f as any)._tipoContrato = empleado.tipoContrato;
    (f as any)._acumulaPrestaciones = empleado.acumulaPrestaciones;
    (f as any)._moneda = empleado.moneda === "USD" ? "USD" : "NIO";
    (f as any)._periodicidad = validarPeriodicidad(empleado.periodicidad);
  }

  // Si algún colaborador del archivo se paga en dólares, el tipo de cambio
  // es obligatorio — mismo motivo que en la planilla a mano (runPayroll).
  const faltaTipoCambio = (filas as any[]).some((f) => f._moneda === "USD") && !tipoCambio;
  if (faltaTipoCambio) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(
        "Hay un colaborador en el archivo que se paga en dólares — indica el tipo de cambio (C$ por US$) de esta corrida."
      )}`
    );
  }

  const periodicidadResumen = resumirPeriodicidad((filas as any[]).map((f) => f._periodicidad as PeriodicidadKey));
  const period = await prisma.payrollPeriod.create({
    data: { companyId, label, periodStart, periodEnd, periodicidad: periodicidadResumen },
  });

  await prisma.payslip.createMany({
    data: (filas as any[]).map((f) => {
      const antiguedadMeses = mesesEntre(new Date(f._startDate), hoy);
      const d = calcularPeriodo({
        bruto: f.grossSalary,
        horasExtraCantidad: f.horasExtraCantidad,
        comisiones: f.comisiones,
        retroactivos: f.retroactivos,
        viaticos: f.viaticos,
        antiguedadMeses,
        otrasDeducciones: f.otrasDeducciones,
        otrasDeduccionesConcepto: f.otrasDeduccionesConcepto,
        exentoIR,
        tipoContrato: f._tipoContrato,
        acumulaPrestaciones: f._acumulaPrestaciones,
        periodicidad: f._periodicidad,
        moneda: f._moneda,
        tipoCambio,
        vacacionesDisfrutadasDias: f.vacacionesDisfrutadasDias,
      });
      return {
        periodId: period.id,
        employeeId: f._employeeId,
        grossSalary: d.bruto,
        horasExtraCantidad: d.horasExtraCantidad,
        horasExtraMonto: d.horasExtraMonto,
        comisiones: d.comisiones,
        retroactivos: d.retroactivos,
        viaticos: d.viaticos,
        provisionAguinaldo: d.provisionAguinaldo,
        provisionVacaciones: d.provisionVacaciones,
        diasVacaciones: d.diasVacaciones,
        provisionIndemnizacion: d.provisionIndemnizacion,
        vacacionesDisfrutadasDias: d.vacacionesDisfrutadasDias,
        vacacionesDisfrutadasMonto: d.vacacionesDisfrutadasMonto,
        otrasDeducciones: d.otrasDeducciones,
        otrasDeduccionesConcepto: d.otrasDeduccionesConcepto,
        inssLaboral: d.inssLaboral,
        irMensual: d.irMensual,
        netPay: d.netoPagar,
        moneda: d.moneda,
        tipoCambioAplicado: d.tipoCambioAplicado ?? null,
        periodicidad: f._periodicidad,
      };
    }),
  });

  const params = new URLSearchParams();
  params.set("periodo", period.id);
  params.set("carga", "ok");
  params.set("agregados", String(filas.length));
  params.set("omitidos", String(errores.length));
  // Detalle de a quién se le omitió y por qué (ej. "Juan Pérez: falta salario
  // válido"), para no tener que adivinar revisando el Excel fila por fila.
  if (errores.length > 0) {
    params.set("omitidosDetalle", JSON.stringify(errores));
  }
  redirect(`/dashboard/historicos?${params.toString()}`);
}

export async function aprobarPlanilla(formData: FormData) {
  const companyId = await requireCompanyId();
  const periodId = String(formData.get("periodId") || "");
  const period = await prisma.payrollPeriod.findUnique({
    where: { id: periodId },
    include: { payslips: true },
  });
  if (!period || period.companyId !== companyId || period.status === "APROBADA") return;

  // Un período de AGUINALDO no es planilla normal: al aprobarse, además de
  // marcarlo APROBADA, hay que REGISTRAR EL PAGO (ProvisionMovement) de cada
  // colaborador, igual que "Registrar pago de aguinaldo" en su detalle — así
  // se descuenta del saldo acumulado y no se puede volver a pagar dos veces.
  if (period.tipo === "AGUINALDO") {
    await prisma.$transaction([
      prisma.payrollPeriod.update({
        where: { id: periodId },
        data: { status: "APROBADA", approvedAt: new Date() },
      }),
      ...period.payslips
        .filter((ps) => Number(ps.netPay) > 0)
        .map((ps) =>
          prisma.provisionMovement.create({
            data: {
              employeeId: ps.employeeId,
              companyId,
              tipo: "AGUINALDO",
              amount: ps.netPay,
              note: `Pago de aguinaldo — período "${period.label}"`,
            },
          })
        ),
    ]);
  } else {
    // Si algún comprobante de este período (normal, no aguinaldo) trae días
    // de "vacaciones disfrutadas" itemizados (ver calcularPeriodo() en
    // src/lib/payroll.ts), al aprobar se descuentan automáticamente del
    // saldo acumulado de días — mismo mecanismo (ProvisionMovement tipo
    // VACACIONES, con `dias`) que ya usa "Registrar vacaciones tomadas" a
    // mano, para no tener también que registrarlas ahí por separado (si se
    // hacen las dos cosas para el mismo período, el saldo quedaría
    // descontado dos veces).
    await prisma.$transaction([
      prisma.payrollPeriod.update({
        where: { id: periodId },
        data: { status: "APROBADA", approvedAt: new Date() },
      }),
      ...period.payslips
        .filter((ps) => Number(ps.vacacionesDisfrutadasDias) > 0)
        .map((ps) =>
          prisma.provisionMovement.create({
            data: {
              employeeId: ps.employeeId,
              companyId,
              tipo: "VACACIONES",
              amount: ps.vacacionesDisfrutadasMonto,
              dias: ps.vacacionesDisfrutadasDias,
              note: `Vacaciones disfrutadas en planilla — período "${period.label}"`,
            },
          })
        ),
    ]);
  }

  redirect(`/dashboard/historicos?periodo=${periodId}`);
}

/**
 * Genera el borrador de pago de aguinaldo (diciembre): para cada colaborador
 * activo con saldo de aguinaldo acumulado, crea un Payslip especial dentro de
 * un PayrollPeriod de tipo AGUINALDO — el monto va íntegro (exento de INSS e
 * IR, Art. 97 CT) y no acumula provisiones nuevas, porque es un pago, no un
 * período trabajado. El saldo se descuenta hasta que el período se aprueba
 * (ver aprobarPlanilla) — así, si se genera dos veces por error antes de
 * aprobar, no se duplica el pago.
 */
export async function generarPreplanillaAguinaldo(formData: FormData) {
  const companyId = await requireCompanyId();
  const label = String(formData.get("label") || "Aguinaldo").trim();
  const fechaPagoRaw = String(formData.get("fechaPago") || "");
  const fechaPago = fechaPagoRaw ? new Date(fechaPagoRaw) : new Date();

  const duplicado = await existeBorradorConEseNombre(companyId, label);
  if (duplicado) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(
        `Ya existe un borrador llamado "${label}" pendiente de aprobación. Ábrelo en Históricos, elimínalo o usa otro nombre.`
      )}`
    );
  }

  const employees = await prisma.employee.findMany({ where: { companyId, active: true } });
  if (employees.length === 0) {
    redirect(`/dashboard/nomina?error=${encodeURIComponent("No hay colaboradores activos.")}`);
  }

  const montos: { employeeId: string; monto: number; moneda: string }[] = [];
  for (const e of employees) {
    const montoFormulario = formData.get(`aguinaldo_${e.id}`);
    const monto =
      montoFormulario !== null
        ? Math.max(Number(montoFormulario) || 0, 0)
        : 0;
    // El aguinaldo está exento de INSS/IR (Art. 97 CT) sin importar la
    // moneda — no hace falta tipo de cambio aquí, solo se guarda en qué
    // moneda se le paga a este colaborador para que el comprobante y el PDF
    // lo muestren bien (US$ en vez de C$ si corresponde).
    if (monto > 0) montos.push({ employeeId: e.id, monto: round2(monto), moneda: e.moneda === "USD" ? "USD" : "NIO" });
  }

  if (montos.length === 0) {
    redirect(
      `/dashboard/nomina?error=${encodeURIComponent(
        "No hay ningún monto de aguinaldo mayor a cero para pagar."
      )}`
    );
  }

  const period = await prisma.payrollPeriod.create({
    data: { companyId, label, tipo: "AGUINALDO", periodStart: fechaPago, periodEnd: fechaPago },
  });

  await prisma.payslip.createMany({
    data: montos.map((m) => ({
      periodId: period.id,
      employeeId: m.employeeId,
      grossSalary: m.monto,
      horasExtraCantidad: 0,
      horasExtraMonto: 0,
      comisiones: 0,
      retroactivos: 0,
      viaticos: 0,
      provisionAguinaldo: 0,
      provisionVacaciones: 0,
      diasVacaciones: 0,
      provisionIndemnizacion: 0,
      vacacionesDisfrutadasDias: 0,
      vacacionesDisfrutadasMonto: 0,
      otrasDeducciones: 0,
      inssLaboral: 0,
      irMensual: 0,
      netPay: m.monto,
      moneda: m.moneda,
    })),
  });

  redirect(`/dashboard/historicos?periodo=${period.id}`);
}

/**
 * Autoservicio para que el propio negocio corrija un error suyo: borra un
 * período que todavía está en BORRADOR (nunca uno ya aprobado, para no
 * perder un registro final).
 */
export async function eliminarBorrador(formData: FormData) {
  const companyId = await requireCompanyId();
  const periodId = String(formData.get("periodId") || "");
  const period = await prisma.payrollPeriod.findUnique({ where: { id: periodId } });
  if (!period || period.companyId !== companyId || period.status !== "BORRADOR") return;
  await prisma.payslip.deleteMany({ where: { periodId } });
  await prisma.payrollPeriod.delete({ where: { id: periodId } });
  redirect("/dashboard/historicos");
}

export async function reportarProblema(formData: FormData) {
  const companyId = await requireCompanyId();
  const category = String(formData.get("category") || "").trim() || null;
  const title = String(formData.get("title") || "").trim();
  const detail = String(formData.get("detail") || "").trim();
  if (!title) return;
  await prisma.supportCase.create({ data: { companyId, category, title, detail } });
  redirect("/dashboard/reportar?ok=1");
}

async function getOwnEmployee(companyId: string, employeeId: string) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
  if (!employee || employee.companyId !== companyId) return null;
  return employee;
}

/** Registra que se pagó el aguinaldo (normalmente en diciembre) — reduce el saldo acumulado. */
export async function pagarAguinaldo(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const amount = Number(formData.get("amount") || 0);
  const note = String(formData.get("note") || "").trim() || null;

  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee) return;
  if (amount <= 0) {
    redirect(`/dashboard/colaboradores/${employeeId}?error=${encodeURIComponent("Ingresa un monto mayor a cero.")}`);
  }

  await prisma.provisionMovement.create({
    data: { employeeId, companyId, tipo: "AGUINALDO", amount, note },
  });
  redirect(`/dashboard/colaboradores/${employeeId}?ok=aguinaldo`);
}

/** Registra días de vacaciones tomados/disfrutados — reduce el saldo acumulado. */
export async function registrarVacacionesTomadas(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const dias = Number(formData.get("dias") || 0);
  const note = String(formData.get("note") || "").trim() || null;

  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee) return;
  if (dias <= 0) {
    redirect(`/dashboard/colaboradores/${employeeId}?error=${encodeURIComponent("Ingresa una cantidad de días mayor a cero.")}`);
  }

  const amount = round2((Number(employee.grossSalary) / 30) * dias);
  await prisma.provisionMovement.create({
    data: { employeeId, companyId, tipo: "VACACIONES", amount, dias, note },
  });
  redirect(`/dashboard/colaboradores/${employeeId}?ok=vacaciones`);
}

/**
 * Da de baja a un colaborador: lo marca inactivo, guarda el motivo de la
 * baja, y congela la liquidación calculada en ese momento (aguinaldo y
 * vacaciones pendientes, más indemnización por antigüedad si el tipo de baja
 * corresponde — ver src/lib/provisiones.ts).
 */
export async function darDeBaja(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const terminationType = String(formData.get("terminationType") || "") as TerminationTypeKey;
  const terminatedAtRaw = String(formData.get("terminatedAt") || "");
  const note = String(formData.get("note") || "").trim() || null;

  // Puede haber varios conceptos de pago pendiente a la vez (quincena, mes
  // adicional, comisión, etc.) — cada fila del formulario manda un par
  // ppConcepto/ppMonto; se emparejan por posición y se descartan los montos
  // en cero (filas vacías que el colaborador nunca llenó).
  const conceptosRaw = formData.getAll("ppConcepto").map((v) => String(v).trim());
  const montosRaw = formData.getAll("ppMonto").map((v) => Number(v) || 0);
  const pagosPendientes: PagoPendienteItem[] = conceptosRaw
    .map((concepto, i) => ({ concepto, monto: montosRaw[i] ?? 0 }))
    .filter((p) => p.monto > 0);

  // Horas extra pendientes de pagar (se valoran con el salario actual del
  // colaborador, con el mismo recargo del 100% que usa la planilla normal).
  const horasExtraCantidad = Math.max(Number(formData.get("horasExtra")) || 0, 0);

  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee || !employee.active) return;

  // Solo hace falta para un colaborador en USD (ver Employee.moneda) — para
  // ubicar el tramo de IR en córdobas antes de convertir de vuelta. Sin esto
  // un colaborador en dólares con vacaciones/horas extra/pagos pendientes
  // gravables no se le calcularía bien el IR de la liquidación.
  const tipoCambioRaw = Number(formData.get("tipoCambio") || 0);
  const tipoCambio = tipoCambioRaw > 0 ? tipoCambioRaw : undefined;
  if (employee.moneda === "USD" && !tipoCambio) {
    redirect(
      `/dashboard/colaboradores/${employeeId}?error=${encodeURIComponent(
        "Este colaborador se paga en dólares — indica el tipo de cambio del día para calcular bien el IR de la liquidación."
      )}`
    );
  }

  if (!Object.keys(TERMINATION_LABELS).includes(terminationType)) {
    redirect(`/dashboard/colaboradores/${employeeId}?error=${encodeURIComponent("Elige un tipo de baja válido.")}`);
  }

  const terminatedAt = terminatedAtRaw ? new Date(terminatedAtRaw) : new Date();
  if (terminatedAt < new Date(employee.startDate)) {
    redirect(
      `/dashboard/colaboradores/${employeeId}?error=${encodeURIComponent(
        "La fecha de baja no puede ser anterior a la fecha de ingreso."
      )}`
    );
  }
  if (pagosPendientes.some((p) => !p.concepto)) {
    redirect(
      `/dashboard/colaboradores/${employeeId}?error=${encodeURIComponent(
        "Todo pago pendiente con un monto debe indicar de qué se trata (ej. \"Quincena 1-15 sept\" o \"Mes adicional\")."
      )}`
    );
  }

  const antiguedadMeses = mesesEntre(new Date(employee.startDate), terminatedAt);
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  const liq = await calcularLiquidacion(
    employeeId,
    terminationType,
    terminatedAt,
    pagosPendientes,
    horasExtraCantidad,
    esExentoIR(company?.regimenFiscal),
    employee.tipoContrato,
    tipoCambio
  );

  const datosComunes = {
    terminationType,
    terminatedAt,
    antiguedadMeses,
    aguinaldoPendiente: liq.aguinaldoSaldo,
    vacacionesPendientes: liq.vacacionesSaldo,
    horasExtraCantidad: liq.horasExtraCantidad,
    horasExtraMonto: liq.horasExtraMonto,
    aplicaIndemnizacion: liq.aplicaIndemnizacion,
    indemnizacion: liq.indemnizacion,
    gravableBruto: liq.gravable.bruto,
    gravableInss: liq.gravable.inss,
    gravableIr: liq.gravable.ir,
    gravableNeto: liq.gravable.neto,
    totalIngresos: liq.totalIngresos,
    total: liq.total,
    moneda: employee.moneda,
    tipoCambioAplicado: employee.moneda === "USD" ? tipoCambio : null,
    note,
  };
  const pagosPendientesData = pagosPendientes.map((p) => ({ concepto: p.concepto, monto: p.monto }));

  await prisma.$transaction([
    prisma.employee.update({
      where: { id: employeeId },
      data: { active: false, terminatedAt, terminationType, terminationNote: note },
    }),
    prisma.liquidacion.upsert({
      where: { employeeId },
      create: {
        employeeId,
        companyId,
        ...datosComunes,
        pagosPendientes: { create: pagosPendientesData },
      },
      update: {
        ...datosComunes,
        // Reemplaza los conceptos anteriores por los nuevos — no se puede
        // dar de baja dos veces al mismo colaborador sin reingresarlo antes,
        // pero por seguridad ante un reintento, se limpia y se vuelve a crear.
        pagosPendientes: {
          deleteMany: {},
          create: pagosPendientesData,
        },
      },
    }),
  ]);

  redirect(`/dashboard/colaboradores/${employeeId}?ok=baja`);
}

/**
 * Reingresa a un colaborador dado de baja por error — lo reactiva y borra
 * su liquidación calculada (no borra el histórico de planillas ni de pagos).
 */
export async function reingresarColaborador(formData: FormData) {
  const companyId = await requireCompanyId();
  const employeeId = String(formData.get("employeeId") || "");
  const employee = await getOwnEmployee(companyId, employeeId);
  if (!employee || employee.active) return;

  await prisma.$transaction([
    prisma.liquidacion.deleteMany({ where: { employeeId } }),
    prisma.employee.update({
      where: { id: employeeId },
      data: { active: true, terminatedAt: null, terminationType: null, terminationNote: null },
    }),
  ]);
  redirect(`/dashboard/colaboradores/${employeeId}?ok=reingreso`);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Envía por correo (vía Resend, ver src/lib/email.ts) el mismo PDF que
 * generan /api/preplanilla y /api/listado-pago — reconstruye el PDF con los
 * mismos datos en vez de pegarle a esos endpoints, para mandarlo como
 * adjunto en el correo. Requiere RESEND_API_KEY configurada en Vercel; si
 * falta, enviarPDFPorCorreo devuelve un error claro en vez de fallar feo.
 */
export async function enviarPlanillaPorCorreo(formData: FormData) {
  const companyId = await requireCompanyId();
  const periodId = String(formData.get("periodId") || "");
  const destinatario = String(formData.get("destinatario") || "").trim();
  const documento = String(formData.get("documento") || "preplanilla"); // "preplanilla" | "listado"
  const mensajePersonal = String(formData.get("mensaje") || "").trim();

  if (!EMAIL_RE.test(destinatario)) {
    redirect(
      `/dashboard/historicos?periodo=${periodId}&correoError=${encodeURIComponent("Ingresa un correo válido.")}`
    );
  }

  const period = await prisma.payrollPeriod.findUnique({
    where: { id: periodId },
    include: { payslips: { include: { employee: true } }, company: true },
  });
  if (!period || period.companyId !== companyId) {
    redirect(`/dashboard/historicos?correoError=${encodeURIComponent("No encontré ese período.")}`);
  }

  let bytes: Uint8Array;
  let nombreArchivo: string;
  let etiquetaDocumento: string;

  if (documento === "listado") {
    if (period!.status !== "APROBADA") {
      redirect(
        `/dashboard/historicos?periodo=${periodId}&correoError=${encodeURIComponent(
          "El listado de pago solo está disponible para planillas ya aprobadas."
        )}`
      );
    }
    bytes = await generarPDFListadoPago({
      empresa: period!.company.name,
      periodo: period!.label,
      estado: period!.status as "BORRADOR" | "APROBADA",
      generadoEl: new Date(),
      filas: period!.payslips.map((ps) => ({
        nombre: ps.employee.fullName,
        cedula: ps.employee.cedula,
        cuentaBancaria: ps.employee.cuentaBancaria,
        neto: Number(ps.netPay),
        moneda: ps.moneda,
      })),
    });
    nombreArchivo = `listado-pago-${period!.label.replace(/[^a-z0-9]+/gi, "-")}.pdf`;
    etiquetaDocumento = "listado de pago";
  } else {
    bytes = await generarPDFPreplanilla({
      empresa: period!.company.name,
      periodo: period!.label,
      estado: period!.status as "BORRADOR" | "APROBADA",
      generadoEl: period!.createdAt,
      aprobadoEl: period!.approvedAt,
      tipoPeriodo: period!.tipo as "NOMINA" | "AGUINALDO",
      filas: period!.payslips.map((ps) => ({
        nombre: ps.employee.fullName,
        codigo: ps.employee.externalCode,
        cedula: ps.employee.cedula,
        fechaIngreso: ps.employee.startDate,
        puesto: ps.employee.role,
        bruto: Number(ps.grossSalary),
        horasExtraCantidad: Number(ps.horasExtraCantidad),
        horasExtraMonto: Number(ps.horasExtraMonto),
        comisiones: Number(ps.comisiones),
        retroactivos: Number(ps.retroactivos),
        viaticos: Number(ps.viaticos),
        otrasDeducciones: Number(ps.otrasDeducciones),
        otrasDeduccionesConcepto: ps.otrasDeduccionesConcepto,
        inss: Number(ps.inssLaboral),
        ir: Number(ps.irMensual),
        neto: Number(ps.netPay),
        esServiciosProfesionales: ps.employee.tipoContrato === "SERVICIOS_PROFESIONALES",
        moneda: ps.moneda,
      })),
    });
    nombreArchivo = `${period!.status === "BORRADOR" ? "preplanilla" : "planilla"}-${period!.label.replace(/[^a-z0-9]+/gi, "-")}.pdf`;
    etiquetaDocumento = period!.status === "BORRADOR" ? "preplanilla" : "planilla";
  }

  // Enlace de aprobación por correo — solo tiene sentido para una preplanilla
  // (status BORRADOR) todavía pendiente de aprobar; un listado de pago o una
  // planilla ya aprobada no necesitan que nadie apruebe nada. El token se
  // genera una sola vez y se reutiliza en envíos siguientes, así el mismo
  // enlace sigue sirviendo si reenvías el correo más adelante. Ver el
  // comentario en schema.prisma sobre por qué esto NO aprueba nada por sí
  // solo dentro del sistema.
  let enlaceAprobacion: string | null = null;
  if (documento === "preplanilla" && period!.status === "BORRADOR") {
    enlaceAprobacion = await obtenerOCrearEnlaceAprobacion(period!.id, period!.clientApprovalToken, destinatario);
  }

  const asunto = `${period!.company.name} — ${etiquetaDocumento}: ${period!.label}`;
  const mensaje =
    (mensajePersonal ? mensajePersonal + "\n\n" : "") +
    `Adjunto el PDF de ${etiquetaDocumento} del período "${period!.label}" de ${period!.company.name}.` +
    (enlaceAprobacion
      ? `\n\nPara aprobar esta prenómina, entra a este enlace:\n${enlaceAprobacion}`
      : "") +
    `\n\n— Enviado desde Ceiba`;

  const resultado = await enviarPDFPorCorreo({
    destinatario,
    asunto,
    mensaje,
    nombreArchivo,
    contenidoPDF: bytes,
  });

  if (!resultado.ok) {
    redirect(
      `/dashboard/historicos?periodo=${periodId}&correoError=${encodeURIComponent(resultado.error || "No se pudo enviar el correo.")}`
    );
  }

  redirect(`/dashboard/historicos?periodo=${periodId}&correoOk=${encodeURIComponent(destinatario)}`);
}

/**
 * Genera (o reutiliza) el enlace de aprobación/confirmación de un período
 * SIN enviar ningún correo — para que lo copies y lo mandes tú mismo por
 * donde quieras (WhatsApp, SMS, tu propio correo). No depende de Resend ni
 * de ninguna variable de entorno de correo.
 *
 * Sirve para los dos momentos del flujo, usando el mismo token: mientras el
 * período está BORRADOR es el enlace para pedirle aprobación al cliente
 * (/aprobar/[token] muestra el botón "Aprobar prenómina"); una vez que el
 * período queda APROBADA, el mismo enlace sirve como confirmación — la
 * página pública ya detecta status === "APROBADA" y solo muestra el
 * resumen (total + colaboradores), sin ningún botón.
 */
export async function generarEnlaceAprobacion(formData: FormData) {
  const companyId = await requireCompanyId();
  const periodId = String(formData.get("periodId") || "");

  const period = await prisma.payrollPeriod.findUnique({ where: { id: periodId } });
  if (!period || period.companyId !== companyId) {
    redirect(`/dashboard/historicos?correoError=${encodeURIComponent("No encontré ese período.")}`);
  }

  await obtenerOCrearEnlaceAprobacion(period!.id, period!.clientApprovalToken);
  redirect(`/dashboard/historicos?periodo=${periodId}&enlaceGenerado=1`);
}

/**
 * Deja que el propio negocio elija a qué correo(s) quiere que le llegue el
 * aviso automático cuando SU cliente aprueba una nómina desde el enlace
 * público (ver avisarAprobacionPorCorreo en src/app/aprobar/[token]/page.tsx).
 * Admite varios correos separados por coma (ej. para que le llegue a dos
 * personas del negocio). Si se deja vacío, el aviso vuelve a caer por
 * defecto a los correos de acceso del negocio en Ceiba.
 */
export async function actualizarCorreoAvisoAprobacion(formData: FormData) {
  const companyId = await requireCompanyId();
  const periodId = String(formData.get("periodId") || "");
  const crudo = String(formData.get("avisoAprobacionEmail") || "").trim();

  const correos = crudo
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const invalido = correos.find((c) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c));
  if (invalido) {
    redirect(
      `/dashboard/historicos?periodo=${periodId}&correoError=${encodeURIComponent(
        `"${invalido}" no parece un correo válido.`
      )}`
    );
  }

  await prisma.company.update({
    where: { id: companyId },
    data: { avisoAprobacionEmail: correos.length > 0 ? correos.join(", ") : null },
  });
  redirect(`/dashboard/historicos?periodo=${periodId}&avisoGuardado=1`);
}
