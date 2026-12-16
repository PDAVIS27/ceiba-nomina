/**
 * Diagnóstico de SOLO LECTURA (no cambia nada en la base de datos) para
 * entender exactamente de dónde sale el "Vacaciones acumuladas" de un
 * colaborador — necesario porque balanceProvisiones() sale de varias
 * fuentes (comprobantes aprobados + tramo prorrateado desde el último) y,
 * sin ver los datos reales, no se puede saber a ciegas cuál está inflando
 * el número.
 *
 * CÓMO CORRERLO (desde la raíz del proyecto, con DATABASE_URL apuntando a
 * tu base de datos real y habiendo corrido `npx prisma generate` antes):
 *
 *   node scripts/diagnostico-vacaciones.js "Alber Evelio Mendoza Silva"
 *
 * (el nombre no necesita ser exacto — busca por coincidencia parcial, sin
 * mayúsculas/acentos).
 */

const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

function round2(n) {
  return Math.round(n * 100) / 100;
}

function diasVacacionesPorDias(dias) {
  return round2(Math.max(dias, 0) / 12);
}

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
      return 30; // MENSUAL
  }
}

function normaliza(s) {
  return String(s ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

// Misma convención 30/360 que usa src/lib/dateUtils.ts.
function diasEntre360(desde, hasta) {
  let d1 = desde.getDate();
  let d2 = hasta.getDate();
  if (d1 === 31) d1 = 30;
  if (d2 === 31 && d1 === 30) d2 = 30;
  return (
    (hasta.getFullYear() - desde.getFullYear()) * 360 +
    (hasta.getMonth() - desde.getMonth()) * 30 +
    (d2 - d1)
  );
}

async function main() {
  const busqueda = process.argv[2];
  if (!busqueda) {
    console.error('Uso: node scripts/diagnostico-vacaciones.js "Nombre del colaborador"');
    process.exitCode = 1;
    return;
  }

  const todos = await prisma.employee.findMany({ where: { active: true } });
  const candidatos = todos.filter((e) => normaliza(e.fullName).includes(normaliza(busqueda)));

  if (candidatos.length === 0) {
    console.log(`No encontré ningún colaborador activo cuyo nombre contenga "${busqueda}".`);
    return;
  }
  if (candidatos.length > 1) {
    console.log(`Hay más de un colaborador que coincide con "${busqueda}":`);
    for (const c of candidatos) console.log(`  - ${c.fullName} (id ${c.id})`);
    console.log("Corre el script de nuevo con el nombre completo para desambiguar.");
    return;
  }

  const employee = candidatos[0];
  console.log(`\n=== ${employee.fullName} ===`);
  console.log(`Fecha de ingreso: ${employee.startDate.toISOString().slice(0, 10)}`);
  console.log(`Salario mensual: ${employee.grossSalary}  |  Moneda: ${employee.moneda}`);
  console.log(`acumulaPrestaciones: ${employee.acumulaPrestaciones}  |  tipoContrato: ${employee.tipoContrato}\n`);

  const payslips = await prisma.payslip.findMany({
    where: { employeeId: employee.id, period: { status: "APROBADA" } },
    include: { period: { select: { label: true, periodStart: true, periodEnd: true, createdAt: true, tipo: true } } },
    orderBy: { createdAt: "asc" },
  });

  console.log(`--- Comprobantes de planillas APROBADAS (${payslips.length}) ---`);
  let sumaDiasGuardados = 0;
  let sumaReconstruida = 0;
  for (const ps of payslips) {
    const diasGuardados = Number(ps.diasVacaciones);
    const provVac = Number(ps.provisionVacaciones);
    const seReconstruye = diasGuardados === 0 && provVac > 0;
    const diasAporte = seReconstruye
      ? diasVacacionesPorDias(diasDelPeriodoPorPeriodicidad(ps.periodicidad))
      : diasGuardados;
    sumaDiasGuardados += diasGuardados;
    sumaReconstruida += diasAporte;
    console.log(
      `  "${ps.period.label}" [${ps.period.tipo}] periodicidad=${ps.periodicidad} ` +
        `periodStart=${ps.period.periodStart?.toISOString().slice(0, 10) ?? "—"} ` +
        `periodEnd=${ps.period.periodEnd?.toISOString().slice(0, 10) ?? "— (null)"} ` +
        `createdAt=${ps.period.createdAt.toISOString().slice(0, 10)}\n` +
        `      provisionVacaciones=${provVac}  diasVacaciones(guardado)=${diasGuardados}  ` +
        `${seReconstruye ? `→ RECONSTRUIDO a ${diasAporte}` : `(se usa tal cual, ${diasAporte})`}`
    );
  }
  console.log(`\nSuma diasVacaciones guardados tal cual en la BD: ${round2(sumaDiasGuardados)}`);
  console.log(`Suma que usa balanceProvisiones() (con reconstrucción incluida): ${round2(sumaReconstruida)}`);

  // Tramo prorrateado: desde el día siguiente al fin de la última planilla
  // aprobada (o la fecha de ingreso si nunca se le ha corrido una) hasta hoy.
  const hoy = new Date();
  const fechasCobertura = payslips.map((p) => p.period.periodEnd ?? p.period.createdAt);
  const ultimaFechaCubierta =
    fechasCobertura.length > 0 ? new Date(Math.max(...fechasCobertura.map((d) => d.getTime()))) : null;
  const desde = ultimaFechaCubierta
    ? new Date(ultimaFechaCubierta.getTime() + 24 * 60 * 60 * 1000)
    : new Date(employee.startDate);

  console.log(`\n--- Tramo prorrateado (desde la última cobertura hasta hoy) ---`);
  console.log(`Última fecha cubierta por una planilla aprobada: ${ultimaFechaCubierta?.toISOString().slice(0, 10) ?? "ninguna — usa fecha de ingreso"}`);
  console.log(`Desde: ${desde.toISOString().slice(0, 10)}   Hasta (hoy): ${hoy.toISOString().slice(0, 10)}`);

  let diasProrrateo = 0;
  let diasVacProrrateo = 0;
  if (employee.acumulaPrestaciones && desde <= hoy) {
    diasProrrateo = diasEntre360(desde, hoy) + 1;
    diasVacProrrateo = diasVacacionesPorDias(diasProrrateo);
  }
  console.log(`Días del tramo (convención 30/360): ${diasProrrateo}`);
  console.log(`Días de vacaciones de ese tramo: ${diasVacProrrateo}`);

  console.log(`\n=== TOTAL "Vacaciones acumuladas" (días) = ${round2(sumaReconstruida + diasVacProrrateo)} ===`);

  const movimientos = await prisma.provisionMovement.findMany({
    where: { employeeId: employee.id, tipo: "VACACIONES" },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\n--- Movimientos de VACACIONES ya registrados/tomados (${movimientos.length}) ---`);
  let sumaTomado = 0;
  for (const m of movimientos) {
    const dias = Number(m.dias ?? 0);
    sumaTomado += dias;
    console.log(`  ${m.createdAt.toISOString().slice(0, 10)}  dias=${dias}  amount=${Number(m.amount)}  nota="${m.note ?? ""}"`);
  }
  console.log(`Suma días disfrutados/tomados: ${round2(sumaTomado)}`);
  console.log(`\n=== SALDO (días) = ${round2(sumaReconstruida + diasVacProrrateo - sumaTomado)} ===\n`);
}

main()
  .catch((err) => {
    console.error("Error corriendo el diagnóstico:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
