import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { balanceProvisiones } from "@/lib/provisiones";
import { mesesEntre } from "@/lib/dateUtils";
import { generarPDFReporteVacaciones, type FilaReporteVacaciones } from "@/lib/pdfPreplanilla";
import { NextResponse } from "next/server";

/**
 * Reporte de vacaciones de toda la empresa, en PDF (un reglón por
 * colaborador ACTIVO): saldo acumulado y vacaciones ya disfrutadas, en días
 * y en córdobas/dólares — mismos números que ya se ven en la tarjeta
 * "Vacaciones" del detalle de cada colaborador (ver balanceProvisiones() en
 * src/lib/provisiones.ts), más una columna de referencia legal ("Según CT":
 * 2.5 días por mes completo trabajado, Art. 76-82 CT) para poder contrastar
 * de un vistazo si el acumulado real de Ceiba cuadra con lo que marca la
 * ley — ver generarPDFReporteVacaciones() en src/lib/pdfPreplanilla.ts.
 */
export async function GET() {
  const session = await getServerSession(authOptions);
  const companyId = (session?.user as any)?.companyId;
  if (!companyId) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  const company = await prisma.company.findUnique({ where: { id: companyId } });

  const employees = await prisma.employee.findMany({
    where: { companyId, active: true },
    orderBy: { fullName: "asc" },
  });

  // balanceProvisiones() hace varias consultas por colaborador — en paralelo
  // para no esperar una por una (la cantidad de colaboradores de una pyme
  // es chica, no hace falta nada más elaborado).
  const balances = await Promise.all(employees.map((e) => balanceProvisiones(e.id)));
  const hoy = new Date();

  const filas: FilaReporteVacaciones[] = employees.map((e, i) => {
    const b = balances[i];
    return {
      nombre: e.fullName,
      puesto: e.role,
      fechaIngreso: new Date(e.startDate),
      mesesTrabajados: mesesEntre(new Date(e.startDate), hoy),
      acumuladoDias: b.vacacionesDiasAcumulado,
      disfrutadoDias: b.vacacionesDiasTomado,
      saldoDias: b.vacacionesDiasSaldo,
      saldoMonto: b.vacacionesSaldo,
      moneda: e.moneda,
    };
  });

  const bytes = await generarPDFReporteVacaciones({
    empresa: company?.name ?? "",
    generadoEl: hoy,
    filas,
  });

  const fecha = hoy.toISOString().slice(0, 10);
  const nombreEmpresa = (company?.name ?? "empresa").replace(/[^a-z0-9]+/gi, "-");

  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="reporte-vacaciones-${nombreEmpresa}-${fecha}.pdf"`,
    },
  });
}
