import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { balanceProvisiones } from "@/lib/provisiones";
import { simboloMoneda } from "@/lib/moneda";
import * as XLSX from "xlsx";
import { NextResponse } from "next/server";

/**
 * Reporte de vacaciones de toda la empresa (un reglón por colaborador
 * ACTIVO): saldo acumulado y vacaciones ya disfrutadas, en días y en
 * córdobas/dólares (según la moneda de cada colaborador) — mismos números
 * que ya se ven en la tarjeta "Vacaciones" del detalle de cada colaborador
 * (ver balanceProvisiones() en src/lib/provisiones.ts), solo que todos
 * juntos en un Excel para descargar.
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

  const encabezados = [
    "Código", "Nombre del colaborador", "Departamento", "Fecha de ingreso", "Moneda",
    "Vacaciones acumuladas (días)", "Vacaciones disfrutadas (días)", "Saldo de vacaciones (días)",
    "Vacaciones acumuladas", "Vacaciones disfrutadas", "Saldo de vacaciones",
  ];

  const filas = employees.map((e, i) => {
    const b = balances[i];
    const simbolo = simboloMoneda(e.moneda);
    return [
      e.externalCode ?? "",
      e.fullName,
      e.role,
      new Date(e.startDate).toISOString().slice(0, 10),
      simboloMoneda(e.moneda) === "US$" ? "Dólares" : "Córdobas",
      Number(b.vacacionesDiasAcumulado.toFixed(2)),
      Number(b.vacacionesDiasTomado.toFixed(2)),
      Number(b.vacacionesDiasSaldo.toFixed(2)),
      `${simbolo} ${b.vacacionesAcumulado.toFixed(2)}`,
      `${simbolo} ${b.vacacionesTomado.toFixed(2)}`,
      `${simbolo} ${b.vacacionesSaldo.toFixed(2)}`,
    ];
  });

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([encabezados, ...filas]);
  ws["!cols"] = [
    { wch: 14 }, { wch: 26 }, { wch: 18 }, { wch: 14 }, { wch: 12 },
    { wch: 16 }, { wch: 16 }, { wch: 16 },
    { wch: 18 }, { wch: 18 }, { wch: 18 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, "Vacaciones");

  const buf: Buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const fecha = new Date().toISOString().slice(0, 10);
  const nombreEmpresa = (company?.name ?? "empresa").replace(/[^a-z0-9]+/gi, "-");

  return new NextResponse(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="reporte-vacaciones-${nombreEmpresa}-${fecha}.xlsx"`,
    },
  });
}
