/**
 * NOTA (dic-2026): el "Vacaciones acumuladas" que ve el colaborador en el
 * balance, el reporte y el diagnóstico YA NO se calcula sumando el campo
 * `diasVacaciones` de cada planilla — ahora se calcula directo desde la
 * fecha de ingreso (ver balanceProvisiones() en src/lib/provisiones.ts).
 * Por eso este script ya no hace falta para corregir ese total, y además
 * puede dar un resultado incorrecto si a algún colaborador se le corrió una
 * planilla parcial (medio mes) con una periodicidad que no correspondía a
 * ese período (ej. un caso real: una quincena corrida como "Mensual" quedó
 * sobre-contada). Si se necesita de todas formas (por ejemplo para que la
 * tabla de histórico muestre un número en vez de 0 en comprobantes viejos),
 * revisar primero caso por caso con --dry-run.
 *
 * Backfill de UNA SOLA VEZ: recalcula Payslip.diasVacaciones para planillas
 * ya aprobadas (o en borrador) que se corrieron ANTES de que esta columna
 * existiera en Ceiba — esas quedaron con 0 días guardados (aunque su monto
 * en córdobas, provisionVacaciones, siempre estuvo bien).
 *
 * Reconstruye los días de la MISMA forma en que calcularPeriodo() los habría
 * calculado en su momento: cada Payslip ya guarda la `periodicidad` que se
 * usó para ESE período específico (copia fija, no cambia aunque el
 * colaborador cambie de periodicidad después) — de ahí se sabe exactamente
 * cuántos días de referencia tuvo ese período (30/15/7/5/7.5), y
 * diasVacaciones = esos días / 12 (ver diasVacacionesPorDias() en
 * src/lib/payroll.ts).
 *
 * Solo toca Payslips con provisionVacaciones > 0 (señal de que ESE período sí
 * acumuló prestaciones — si el colaborador tenía acumulaPrestaciones
 * apagado, o era un pago de aguinaldo, provisionVacaciones ya es 0 y se deja
 * tal cual, en 0 días también). Es seguro correrlo más de una vez (idempotente):
 * si ya tiene el valor correcto, no cambia nada.
 *
 * CÓMO CORRERLO (desde la raíz del proyecto, con las dependencias ya
 * instaladas y DATABASE_URL apuntando a tu base de datos real):
 *
 *   node scripts/backfill-dias-vacaciones.js --dry-run
 *     → Solo MUESTRA qué cambiaría, sin tocar la base de datos. Corre esto
 *       primero y revisa el listado.
 *
 *   node scripts/backfill-dias-vacaciones.js
 *     → Aplica los cambios de verdad.
 *
 * Requiere haber corrido antes `npx prisma generate` (igual que para
 * cualquier otro comando de Prisma en tu máquina).
 */

const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

// Misma tabla que calcularPeriodo() en src/lib/payroll.ts — días de
// referencia según la periodicidad guardada en cada Payslip.
function diasDelPeriodoPorPeriodicidad(periodicidad) {
  switch (periodicidad) {
    case "SEMANAL_4":
      return 7.5;
    case "SEMANAL_5":
      return 5;
    case "SEMANAL":
      return 7;
    case "QUINCENAL":
      return 15;
    default:
      return 30; // MENSUAL (y cualquier valor desconocido, igual que normalizarPeriodicidad)
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function diasVacacionesPorDias(dias) {
  return round2(Math.max(dias, 0) / 12);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");

  // Trae TODOS los payslips de planillas normales (no aguinaldo, ese nunca
  // acumula días nuevos) que sí acumularon vacaciones en plata — esas son
  // las candidatas a corregir.
  const payslips = await prisma.payslip.findMany({
    where: {
      provisionVacaciones: { gt: 0 },
      period: { tipo: "NOMINA" },
    },
    include: {
      employee: { select: { fullName: true } },
      period: { select: { label: true, tipo: true } },
    },
    orderBy: [{ employeeId: "asc" }, { createdAt: "asc" }],
  });

  console.log(`Encontrados ${payslips.length} comprobantes de planilla normal con provisión de vacaciones > 0.\n`);

  let corregidos = 0;
  let yaCorrectos = 0;

  for (const ps of payslips) {
    const diasDelPeriodo = diasDelPeriodoPorPeriodicidad(ps.periodicidad);
    const diasCorrectos = diasVacacionesPorDias(diasDelPeriodo);
    const diasActuales = Number(ps.diasVacaciones);

    if (Math.abs(diasActuales - diasCorrectos) < 0.001) {
      yaCorrectos++;
      continue;
    }

    corregidos++;
    console.log(
      `${ps.employee.fullName} — período "${ps.period.label}" (${ps.periodicidad}): ` +
        `${diasActuales.toFixed(2)} → ${diasCorrectos.toFixed(2)} días`
    );

    if (!dryRun) {
      await prisma.payslip.update({
        where: { id: ps.id },
        data: { diasVacaciones: diasCorrectos },
      });
    }
  }

  console.log(
    `\n${dryRun ? "[DRY RUN — nada se guardó] " : ""}Corregidos: ${corregidos}. Ya estaban correctos: ${yaCorrectos}.`
  );
}

main()
  .catch((err) => {
    console.error("Error corriendo el backfill:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
